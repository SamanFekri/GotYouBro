import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/index.js';
import { MIGRATIONS_DIR, runMigrations, type Db } from '../database/client.js';
import * as schema from '../database/schema.js';
import { AppError } from '../lib/errors.js';
import { resolveInside } from '../lib/filenames.js';
import { newId } from '../lib/ids.js';
import type { BackupQueue } from '../workers/backup-queue.js';
import type { SelfBackupService } from './self-backup.service.js';
import type { SettingsService } from './settings.service.js';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0');
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);
/** Upper bound for the decompressed database (guards against gzip bombs). */
const MAX_DATABASE_BYTES = 8 * 1024 ** 3;
/** Tables every GotYouBro database has. */
const REQUIRED_TABLES = ['users', 'services', 'settings', '__drizzle_migrations'];
/** How many pre-restore safety copies to keep in the data folder. */
const KEEP_SAFETY_COPIES = 3;
const ATTACHED = 'restore_src';

export interface RestoreResult {
  restoredAt: Date;
  /** Name of the copy of the previous database, kept in the data folder. */
  safetyCopy: string;
  tables: number;
  rows: number;
}

/**
 * Replaces all of GotYouBro's data with a backup made by the database backup feature (the
 * `.sqlite.gz` it sends or offers for download, or the plain `.sqlite` inside it).
 *
 * The upload is checked (SQLite file, integrity, GotYouBro tables, not from a newer version) and
 * migrated to the current schema on a temporary copy. Then every table of the live database is
 * replaced in a single transaction, so a failure leaves the current data untouched and no restart
 * is needed. A copy of the data as it was before is kept in the data folder.
 */
export class DatabaseRestoreService {
  private restoring = false;

  constructor(
    private readonly db: Db,
    private readonly config: AppConfig,
    private readonly settings: SettingsService,
    private readonly selfBackup: SelfBackupService,
    private readonly backupQueue: BackupQueue,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
    private readonly migrationsFolder = MIGRATIONS_DIR,
  ) {}

  get isRestoring(): boolean {
    return this.restoring;
  }

  /** `upload` is a temp file (gzipped or plain SQLite); it is deleted afterwards. */
  async restore(upload: string): Promise<RestoreResult> {
    if (this.restoring) throw new AppError('CONFLICT', 'A restore is already in progress');
    this.restoring = true;
    const work = resolveInside(this.config.tmpDir, `restore-${newId()}.sqlite`);
    try {
      this.assertIdle();
      await this.decompress(upload, work);
      await this.prepare(work);
      const safetyCopy = await this.saveSafetyCopy();
      this.assertIdle(); // again: the checks above were async
      const { tables, rows } = this.replaceAll(work);
      this.settings.clearCache();
      this.logger.warn({ tables, rows, safetyCopy }, 'Database restored from a backup');
      return { restoredAt: this.now(), safetyCopy, tables, rows };
    } finally {
      this.restoring = false;
      await Promise.all([upload, work].map((f) => fs.rm(f, { force: true }).catch(() => undefined)));
      await fs.rm(`${work}-wal`, { force: true }).catch(() => undefined);
      await fs.rm(`${work}-shm`, { force: true }).catch(() => undefined);
    }
  }

  private assertIdle(): void {
    if (this.selfBackup.status().running) throw new AppError('CONFLICT', 'A database backup is running: try again when it has finished');
    const queue = this.backupQueue.size;
    if (queue.running || queue.pending) throw new AppError('CONFLICT', 'Backups are being delivered right now: try again in a minute');
  }

  /** Copies the upload to `target`, gunzipping it if needed, and checks it is an SQLite file. */
  private async decompress(upload: string, target: string): Promise<void> {
    const head = Buffer.alloc(16);
    const fh = await fs.open(upload, 'r');
    try {
      await fh.read(head, 0, 16, 0);
    } finally {
      await fh.close();
    }
    const gzipped = head.subarray(0, 2).equals(GZIP_MAGIC);
    if (!gzipped && !head.equals(SQLITE_MAGIC)) throw invalid('Not a GotYouBro database backup (expected .sqlite.gz or .sqlite)');

    let size = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        cb(size > MAX_DATABASE_BYTES ? invalid('The database in this backup is too large') : null, chunk);
      },
    });
    try {
      const source = createReadStream(upload);
      const output = createWriteStream(target, { mode: 0o600 });
      if (gzipped) await pipeline(source, createGunzip(), limit, output);
      else await pipeline(source, limit, output);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw invalid(`The backup file is damaged: ${(err as Error).message}`);
    }

    const restoredHead = Buffer.alloc(16);
    const out = await fs.open(target, 'r');
    try {
      await out.read(restoredHead, 0, 16, 0);
    } finally {
      await out.close();
    }
    if (!restoredHead.equals(SQLITE_MAGIC)) throw invalid('Not a GotYouBro database backup (the archive does not contain an SQLite database)');
  }

  /** Validates the copy and brings it to the current schema. */
  private async prepare(file: string): Promise<void> {
    let sqlite: Database.Database;
    try {
      sqlite = new Database(file, { fileMustExist: true });
    } catch (err) {
      throw invalid(`Cannot open the database in this backup: ${(err as Error).message}`);
    }
    try {
      let integrity: unknown;
      try {
        integrity = sqlite.pragma('integrity_check', { simple: true });
      } catch (err) {
        throw invalid(`The database in this backup is damaged: ${(err as Error).message}`);
      }
      if (integrity !== 'ok') throw invalid('The database in this backup is damaged (integrity check failed)');

      const tables = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]);
      const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
      if (missing.length) throw invalid('Not a GotYouBro database backup (its tables are missing)');

      // Drizzle records each applied migration with its journal timestamp.
      const applied = (sqlite.prepare('SELECT MAX(created_at) FROM __drizzle_migrations').pluck().get() as number | null) ?? 0;
      if (applied > (await this.latestMigration())) {
        throw invalid('This backup was made by a newer version of GotYouBro: upgrade GotYouBro first, then restore it');
      }

      // An older backup gets the same migrations the app ran on itself at startup.
      sqlite.pragma('foreign_keys = ON');
      runMigrations(drizzle(sqlite, { schema }) as Db, this.migrationsFolder);
      sqlite.pragma('journal_mode = DELETE'); // fold any WAL back into the file before it is attached
    } finally {
      sqlite.close();
    }
  }

  private async latestMigration(): Promise<number> {
    const journal = JSON.parse(await fs.readFile(path.join(this.migrationsFolder, 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<{ when: number }>;
    };
    return Math.max(0, ...journal.entries.map((e) => e.when));
  }

  /** Keeps the current data in the data folder (newest KEEP_SAFETY_COPIES), so a restore can be undone. */
  private async saveSafetyCopy(): Promise<string> {
    const stamp = this.now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const name = `pre-restore-${stamp}-${newId().slice(0, 6)}.sqlite`;
    await fs.mkdir(this.config.dataDir, { recursive: true });
    await this.db.$client.backup(resolveInside(this.config.dataDir, name));
    await fs.chmod(resolveInside(this.config.dataDir, name), 0o600).catch(() => undefined);

    const copies = (await fs.readdir(this.config.dataDir)).filter((f) => /^pre-restore-.*\.sqlite$/.test(f)).sort();
    for (const old of copies.slice(0, -KEEP_SAFETY_COPIES)) {
      await fs.rm(resolveInside(this.config.dataDir, old), { force: true }).catch(() => undefined);
    }
    return name;
  }

  /** Replaces every table's rows with the backup's, in one transaction on the live connection. */
  private replaceAll(file: string): { tables: number; rows: number } {
    const live = this.db.$client;
    live.prepare(`ATTACH DATABASE ? AS ${ATTACHED}`).run(file);
    try {
      const names = (schemaName: string) =>
        live
          .prepare(`SELECT name FROM ${schemaName}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
          .pluck()
          .all() as string[];
      const columns = (schemaName: string, table: string) =>
        (live.pragma(`${schemaName}.table_info(${quote(table)})`) as Array<{ name: string }>).map((c) => c.name);

      const liveTables = names('main');
      const sourceTables = new Set(names(ATTACHED));
      let rows = 0;

      live.transaction(() => {
        // Checked once at the end instead of per row; ON DELETE actions still run (harmless: all is replaced).
        live.pragma('defer_foreign_keys = ON');
        for (const table of liveTables) live.prepare(`DELETE FROM main.${quote(table)}`).run();
        for (const table of liveTables) {
          if (!sourceTables.has(table)) continue;
          const source = new Set(columns(ATTACHED, table));
          const shared = columns('main', table).filter((c) => source.has(c)).map(quote).join(', ');
          if (!shared) continue;
          rows += live.prepare(`INSERT INTO main.${quote(table)} (${shared}) SELECT ${shared} FROM ${ATTACHED}.${quote(table)}`).run().changes;
        }
        const violations = live.pragma('main.foreign_key_check') as unknown[];
        if (violations.length) throw invalid('The backup has inconsistent data (broken references); nothing was changed');
      })();
      return { tables: liveTables.length, rows };
    } finally {
      live.prepare(`DETACH DATABASE ${ATTACHED}`).run();
    }
  }
}

function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function invalid(message: string): AppError {
  return new AppError('INVALID_FILE', message);
}
