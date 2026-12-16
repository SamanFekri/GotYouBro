/**
 * Runs the real server entrypoint (src/index.ts) in a child process and checks that SIGTERM and
 * SIGINT lead to a clean, logged shutdown with exit code 0, as `docker stop` relies on.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SERVER_DIR = path.resolve(import.meta.dirname, '..');
const tsxLoader = createRequire(import.meta.url).resolve('tsx');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

describe.skipIf(process.platform === 'win32')('graceful shutdown', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyb-shutdown-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  // The bot token case starts Telegraf without launching it (BOT_ENABLED=false, Telegram unreachable):
  // bot.stop() throws then, which used to abort the shutdown before SQLite was closed.
  it.each([
    ['SIGTERM', '', 'false'],
    ['SIGINT', '', 'false'],
    ['SIGTERM', '1:not-a-real-token', 'false'],
    ['SIGTERM', '1:not-a-real-token', 'true'], // launch fails: Telegram is unreachable
  ] as const)('exits cleanly on %s (bot token: %j, bot enabled: %s)', async (signal, botToken, botEnabled) => {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', tsxLoader, 'src/index.ts'], {
      cwd: SERVER_DIR,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'development',
        LOG_LEVEL: 'info',
        HOST: '127.0.0.1',
        PORT: String(port),
        DATABASE_URL: `file:${path.join(dir, 'test.db')}`,
        TELEGRAM_BOT_TOKEN: botToken,
        BOT_ENABLED: botEnabled,
        // Unroutable, so the startup check fails fast without reaching the real Telegram API.
        TELEGRAM_API_ROOT: 'http://127.0.0.1:9',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.on('data', (d) => (logs += d));
    child.stderr.on('data', (d) => (logs += d));
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));

    // Wait until it serves /ready, then stop it the way Docker does.
    for (const end = Date.now() + 15_000; ; ) {
      const ok = await fetch(`http://127.0.0.1:${port}/ready`).then((r) => r.ok, () => false);
      if (ok) break;
      if (Date.now() > end || child.exitCode !== null) throw new Error(`server did not start:\n${logs}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    child.kill(signal);

    expect(await exited, logs).toBe(0);
    expect(logs).toContain('"msg":"Shutting down"');
    expect(logs).toContain('"msg":"Shutdown complete"');
    expect(logs).not.toContain('Shutdown failed');
  }, 30_000);
});
