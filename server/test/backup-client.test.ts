/**
 * Lifecycle tests for the Node backup client (examples/node/backup.mjs). A fake `pg_dump` on PATH
 * stands in for the real tool and a stub HTTP server for GotYouBro, so no database is touched.
 * The point: whatever happens, the dump tool must be stopped and reaped before the client exits.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const CLIENT = path.resolve(import.meta.dirname, '../../examples/node/backup.mjs');
const isWindows = process.platform === 'win32';

const FAKE_PG_DUMP = `#!/bin/sh
echo $$ > "$FAKE_DIR/pid"
echo "$@" > "$FAKE_DIR/argv"
case "$FAKE_MODE" in
  ok) printf 'CREATE TABLE t (x int);\\nINSERT INTO t VALUES (1);\\n' ;;
  fail) echo "pg_dump: connection refused" >&2; exit 3 ;;
  hang) exec sleep 30 ;;
esac
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms = 5000) {
  for (const end = Date.now() + ms; !check(); ) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe.skipIf(isWindows)('backup client: dump process lifecycle', () => {
  let dir: string;
  let tmp: string;
  let server: http.Server;
  let url: string;
  let uploads: Buffer[];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET') return res.end(JSON.stringify({ data: { limits: { maxBackupBytes: 50 * 1024 * 1024 } } }));
        uploads.push(Buffer.concat(chunks));
        res.end(JSON.stringify({ data: { id: 'bk_1', status: 'DELIVERED' } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  beforeEach(() => {
    uploads = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyb-client-'));
    tmp = path.join(dir, 'tmp');
    fs.mkdirSync(tmp);
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'pg_dump'), FAKE_PG_DUMP, { mode: 0o755 });
  });
  afterEach(() => {
    const pidFile = path.join(dir, 'pid');
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (alive(pid)) process.kill(pid, 'SIGKILL'); // never leave a stray process behind
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function runClient(mode: 'ok' | 'fail' | 'hang', extraArgs: string[] = []) {
    const child = spawn(process.execPath, [CLIENT, 'postgres', 'postgres://app:s3cret@db.local:5432/app', ...extraArgs], {
      env: {
        ...process.env,
        PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`,
        TMPDIR: tmp,
        FAKE_DIR: dir,
        FAKE_MODE: mode,
        GOTYOUBRO_URL: url,
        GOTYOUBRO_TOKEN: 'gyb_test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const exited = new Promise<{ code: number | null; output: string }>((resolve) => child.on('close', (code) => resolve({ code, output })));
    return { child, exited };
  }

  const dumpPid = () => Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
  const tmpIsEmpty = () => fs.readdirSync(tmp).length === 0;

  it('backs up successfully, keeps the password off the command line and cleans up', async () => {
    const { code, output } = await runClient('ok').exited;
    expect(code, output).toBe(0);
    expect(uploads).toHaveLength(1);
    expect(gunzipSync(uploads[0]!).toString()).toContain('INSERT INTO t VALUES (1);');
    expect(fs.readFileSync(path.join(dir, 'argv'), 'utf8')).not.toContain('s3cret');
    expect(alive(dumpPid())).toBe(false);
    expect(tmpIsEmpty()).toBe(true);
  });

  it('fails when the dump tool fails, uploads nothing and cleans up', async () => {
    const { code, output } = await runClient('fail').exited;
    expect(code).toBe(1);
    expect(output).toMatch(/pg_dump exited with code 3/);
    expect(uploads).toHaveLength(0);
    expect(tmpIsEmpty()).toBe(true);
  });

  it('kills and reaps a hanging dump on --timeout', async () => {
    const started = Date.now();
    const { code, output } = await runClient('hang', ['--timeout', '1']).exited;
    expect(code).toBe(1);
    expect(output).toMatch(/longer than 1s/);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(alive(dumpPid())).toBe(false);
    expect(uploads).toHaveLength(0);
    expect(tmpIsEmpty()).toBe(true);
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('stops the dump on %s instead of orphaning it', async (signal) => {
    const { child, exited } = runClient('hang');
    await waitFor(() => fs.existsSync(path.join(dir, 'pid')) && fs.readFileSync(path.join(dir, 'pid'), 'utf8').trim() !== '');
    const pid = dumpPid();
    expect(alive(pid)).toBe(true);
    child.kill(signal);
    const { code } = await exited;
    expect(code).toBe(128 + os.constants.signals[signal]);
    expect(alive(pid)).toBe(false);
    expect(tmpIsEmpty()).toBe(true);
  });

  it('leaves nothing running after repeated backups', async () => {
    const pids: number[] = [];
    for (let i = 0; i < 3; i++) {
      const { code, output } = await runClient('ok').exited;
      expect(code, output).toBe(0);
      pids.push(dumpPid());
    }
    expect(uploads).toHaveLength(3);
    expect(pids.filter(alive)).toEqual([]);
  });
});
