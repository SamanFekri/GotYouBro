import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, runMigrations, type Db } from '../src/database/client.js';
import * as schema from '../src/database/schema.js';
import { nextDailyRun } from '../src/lib/schedule.js';
import { ADMIN_TELEGRAM_ID, createHarness, createService, createUser, multipart, sessionHeaders, type TestHarness } from './helpers.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe('GotYouBro database backup: daily schedule, download and restore', () => {
  let h: TestHarness;
  let scratch: string;
  beforeEach(async () => {
    h = await createHarness();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gyb-restore-'));
  });
  afterEach(async () => {
    await h.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const admin = () => h.ctx.users.getByTelegramId(ADMIN_TELEGRAM_ID) ?? createUser(h, ADMIN_TELEGRAM_ID);
  const call = (method: 'GET' | 'PUT' | 'POST', url: string, user = admin(), payload?: unknown) =>
    h.app.inject({ method, url: `/api/v1/admin${url}`, headers: sessionHeaders(h, user), payload: payload as object });
  const restore = (content: Buffer, query = '?confirm=true', filename = 'backup.sqlite.gz') => {
    const mp = multipart(filename, content);
    return h.app.inject({
      method: 'POST',
      url: `/api/v1/admin/self-backup/restore${query}`,
      headers: { ...sessionHeaders(h, admin()), ...mp.headers },
      payload: mp.payload,
    });
  };
  const snapshotGz = async () => {
    const snap = await h.ctx.selfBackup.createSnapshot();
    const content = fs.readFileSync(snap.path);
    await snap.cleanup();
    return content;
  };
  const serviceNames = () => h.ctx.db.select().from(schema.services).all().map((s) => s.name).sort();
  const tmpFiles = () => (fs.existsSync(h.ctx.config.tmpDir) ? fs.readdirSync(h.ctx.config.tmpDir) : []);

  // ---------------------------------------------------------------- daily schedule

  describe('daily schedule', () => {
    it('runs once a day at the chosen time', async () => {
      const now = h.clock.now().getTime();
      const res = await call('PUT', '/self-backup', admin(), { enabled: true, schedule: 'daily', dailyTime: '03:00', timeZone: 'UTC' });
      expect(res.statusCode).toBe(200);
      const first = nextDailyRun(now, '03:00', 'UTC');
      expect(res.json().data).toMatchObject({ schedule: 'daily', dailyTime: '03:00', timeZone: 'UTC', nextRunAt: new Date(first).toISOString() });

      const svc = h.ctx.selfBackup;
      expect(svc.isDue()).toBe(false); // saving the schedule doesn't run it right away
      h.clock.advance(first - now - MINUTE);
      expect(svc.isDue()).toBe(false);
      h.clock.advance(2 * MINUTE);
      expect(svc.isDue()).toBe(true);

      await svc.run('schedule');
      expect(h.telegram.documents).toHaveLength(1);
      expect(svc.isDue()).toBe(false);
      expect(svc.status().nextRunAt?.toISOString()).toBe(new Date(first + DAY).toISOString());
    });

    it('uses the chosen time zone', async () => {
      const res = await call('PUT', '/self-backup', admin(), { enabled: true, schedule: 'daily', dailyTime: '09:30', timeZone: 'Asia/Tokyo' });
      const next = new Date(res.json().data.nextRunAt);
      const local = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(next);
      expect(local).toBe('09:30');
      expect(next.getUTCHours()).toBe(0); // 09:30 JST = 00:30 UTC
      expect(next.getTime()).toBeGreaterThan(h.clock.now().getTime());
    });

    it('catches up once after downtime and ignores manual runs', async () => {
      await call('PUT', '/self-backup', admin(), { enabled: true, schedule: 'daily', dailyTime: '03:00', timeZone: 'UTC' });
      const svc = h.ctx.selfBackup;
      const planned = svc.status().nextRunAt!.getTime();

      await svc.run('manual'); // "Back up now" doesn't move the daily time
      expect(svc.status().nextRunAt!.getTime()).toBe(planned);

      h.clock.advance(3 * DAY); // server was down for days
      expect(svc.isDue()).toBe(true);
      await svc.run('schedule');
      expect(svc.isDue()).toBe(false); // one catch-up run, not three
      expect(svc.status().nextRunAt!.getTime()).toBeGreaterThan(h.clock.now().getTime());
    });

    it('keeps interval schedules working for existing settings', async () => {
      const res = await call('PUT', '/self-backup', admin(), { enabled: true, intervalHours: 6 });
      expect(res.json().data).toMatchObject({ schedule: 'interval', intervalHours: 6 });
      expect(h.ctx.selfBackup.isDue()).toBe(true);
    });

    it('validates the time and time zone', async () => {
      expect((await call('PUT', '/self-backup', admin(), { enabled: true, schedule: 'daily', dailyTime: '25:00', timeZone: 'UTC' })).statusCode).toBe(400);
      expect((await call('PUT', '/self-backup', admin(), { enabled: true, schedule: 'daily', dailyTime: '3:00', timeZone: 'UTC' })).statusCode).toBe(400);
      expect((await call('PUT', '/self-backup', admin(), { enabled: true, schedule: 'daily', dailyTime: '03:00', timeZone: 'Mars/Olympus' })).statusCode).toBe(400);
      expect((await call('PUT', '/self-backup', admin(), { enabled: true, schedule: 'weekly' })).statusCode).toBe(400);
    });
  });

  // ---------------------------------------------------------------- download

  describe('download', () => {
    it('downloads a gzipped SQLite snapshot through a short-lived link', async () => {
      createService(h, createUser(h), { name: 'Shop' });
      const link = await call('POST', '/self-backup/download-link');
      expect(link.statusCode).toBe(200);
      const { url, filename } = link.json().data;
      expect(url).toMatch(/^\/api\/v1\/self-backup\/download\/[\w-]+$/);
      expect(filename).toMatch(/^gotyoubro-\d{8}T\d{6}Z\.sqlite\.gz$/);

      const res = await h.app.inject({ method: 'GET', url }); // no Authorization header needed
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/gzip');
      expect(res.headers['content-disposition']).toMatch(/^attachment; filename="gotyoubro-\d{8}T\d{6}Z\.sqlite\.gz"$/);
      expect(gunzipSync(res.rawPayload).subarray(0, 15).toString()).toBe('SQLite format 3');
      await new Promise((r) => setTimeout(r, 50));
      expect(tmpFiles()).toEqual([]); // temp snapshot removed after sending
    });

    it('rejects unknown and expired links, and non-admins', async () => {
      expect((await h.app.inject({ method: 'GET', url: '/api/v1/self-backup/download/AAAAAAAAAAAAAAAAAAAAAAAA' })).statusCode).toBe(404);
      const { url } = (await call('POST', '/self-backup/download-link')).json().data;
      h.clock.advance(3 * MINUTE);
      expect((await h.app.inject({ method: 'GET', url })).statusCode).toBe(404);
      expect((await call('POST', '/self-backup/download-link', createUser(h))).statusCode).toBe(403);
    });
  });

  // ---------------------------------------------------------------- restore

  describe('restore', () => {
    it('replaces all data with the backup and keeps a safety copy of the previous data', async () => {
      const owner = createUser(h);
      createService(h, owner, { name: 'Shop' });
      const backup = await snapshotGz();
      createService(h, owner, { name: 'Added later' });
      expect(serviceNames()).toEqual(['Added later', 'Shop']);

      const res = await restore(backup);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data).toMatchObject({ safetyCopy: expect.stringMatching(/^pre-restore-.*\.sqlite$/), rows: expect.any(Number) });
      expect(serviceNames()).toEqual(['Shop']);

      // The safety copy holds the data from before the restore.
      const copy = new Database(path.join(h.ctx.config.dataDir, res.json().data.safetyCopy), { readonly: true });
      expect((copy.prepare('SELECT name FROM services ORDER BY name').pluck().all() as string[])).toEqual(['Added later', 'Shop']);
      copy.close();

      expect(h.ctx.audit.list(10, 0).items.some((e: { action: string }) => e.action === 'self-backup.restore')).toBe(true);
      expect(tmpFiles()).toEqual([]);
    });

    it('accepts the plain .sqlite file from inside the .gz', async () => {
      createService(h, createUser(h), { name: 'Plain' });
      const plain = gunzipSync(await snapshotGz());
      createService(h, createUser(h), { name: 'Later' });
      expect((await restore(plain, '?confirm=true', 'db.sqlite')).statusCode).toBe(200);
      expect(serviceNames()).toEqual(['Plain']);
    });

    it('requires explicit confirmation and an admin', async () => {
      const backup = await snapshotGz();
      expect((await restore(backup, '')).statusCode).toBe(400);
      const mp = multipart('b.sqlite.gz', backup);
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/v1/admin/self-backup/restore?confirm=true',
        headers: { ...sessionHeaders(h, createUser(h)), ...mp.headers },
        payload: mp.payload,
      });
      expect(res.statusCode).toBe(403);
    });

    it('rejects files that are not GotYouBro backups and leaves the data untouched', async () => {
      createService(h, createUser(h), { name: 'Keep me' });

      const other = path.join(scratch, 'other.sqlite');
      const db = new Database(other);
      db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)');
      db.close();

      for (const [content, message] of [
        [Buffer.from('hello, not a database'), /Not a GotYouBro database/],
        [gzipSync(Buffer.from('gzipped text, not a database')), /does not contain an SQLite database/],
        [(await snapshotGz()).subarray(0, 200), /damaged/],
        [fs.readFileSync(other), /tables are missing/],
      ] as const) {
        const res = await restore(content);
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toMatchObject({ code: 'INVALID_FILE', message: expect.stringMatching(message) });
      }
      expect(serviceNames()).toEqual(['Keep me']);
      expect(tmpFiles()).toEqual([]);
    });

    it('refuses a backup from a newer GotYouBro version', async () => {
      const file = path.join(scratch, 'newer.sqlite');
      fs.writeFileSync(file, gunzipSync(await snapshotGz()));
      const db = new Database(file);
      db.prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', ?)").run(Date.now() + 365 * DAY);
      db.close();
      const res = await restore(fs.readFileSync(file));
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toMatch(/newer version/);
    });

    it('upgrades a backup from an older version to the current schema', async () => {
      // A database that only has the first migration, as an old release would have made it.
      const oldMigrations = path.join(scratch, 'migrations');
      fs.cpSync(MIGRATIONS_DIR, oldMigrations, { recursive: true });
      const journalFile = path.join(oldMigrations, 'meta', '_journal.json');
      const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
      const total = journal.entries.length;
      journal.entries = journal.entries.slice(0, 1);
      fs.writeFileSync(journalFile, JSON.stringify(journal));

      const file = path.join(scratch, 'old.sqlite');
      const sqlite = new Database(file);
      runMigrations(drizzle(sqlite, { schema }) as Db, oldMigrations);
      sqlite.close();

      const res = await restore(fs.readFileSync(file));
      expect(res.statusCode, res.body).toBe(200);
      expect(h.ctx.db.$client.prepare('SELECT COUNT(*) FROM __drizzle_migrations').pluck().get()).toBe(total);
      expect(serviceNames()).toEqual([]);
    });

    it('rolls back if the backup has broken references', async () => {
      createService(h, createUser(h), { name: 'Original' });
      const file = path.join(scratch, 'broken.sqlite');
      fs.writeFileSync(file, gunzipSync(await snapshotGz()));
      const db = new Database(file);
      db.pragma('foreign_keys = OFF');
      db.exec('DELETE FROM users'); // services now point at users that don't exist
      db.close();

      const res = await restore(fs.readFileSync(file));
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toMatch(/broken references/);
      expect(serviceNames()).toEqual(['Original']);
      expect(h.ctx.users.getByTelegramId(ADMIN_TELEGRAM_ID)).toBeDefined();
    });

    it('refuses while backups are being delivered', async () => {
      const backup = await snapshotGz();
      Object.defineProperty(h.ctx.backupQueue, 'size', { get: () => ({ pending: 1, running: 0 }), configurable: true });
      const res = await restore(backup);
      expect(res.statusCode).toBe(409);
      expect(tmpFiles()).toEqual([]);
    });
  });
});
