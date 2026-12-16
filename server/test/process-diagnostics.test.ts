import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startProcessWatchdog, zombieChildren } from '../src/lib/process-diagnostics.js';

/** A fake procfs: one directory per PID with a `stat` file in the kernel's format. */
function fakeProc(root: string, procs: Array<{ pid: number; comm: string; state: string; ppid: number }>) {
  for (const p of procs) {
    fs.mkdirSync(path.join(root, String(p.pid)), { recursive: true });
    fs.writeFileSync(path.join(root, String(p.pid), 'stat'), `${p.pid} (${p.comm}) ${p.state} ${p.ppid} 1 1 0 -1 4194560 0 0`);
  }
  fs.mkdirSync(path.join(root, 'self'), { recursive: true }); // non-numeric entries are skipped
}

function captureLogger() {
  const lines: Array<{ level: number; msg: string; count?: number }> = [];
  const logger = pino({ level: 'info' }, { write: (s: string) => lines.push(JSON.parse(s)) });
  return { logger, lines };
}

describe('process diagnostics', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gyb-proc-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('finds only zombie children of the given parent', () => {
    fakeProc(root, [
      { pid: 1, comm: 'node', state: 'S', ppid: 0 },
      { pid: 20, comm: 'node', state: 'Z', ppid: 1 },
      { pid: 33, comm: 'weird ) name (Z 1', state: 'Z', ppid: 1 }, // comm with spaces and parens
      { pid: 46, comm: 'node', state: 'S', ppid: 1 }, // running child: fine
      { pid: 59, comm: 'sh', state: 'Z', ppid: 7 }, // zombie of another parent
    ]);
    expect(zombieChildren(1, root)?.sort((a, b) => a - b)).toEqual([20, 33]);
    expect(zombieChildren(7, root)).toEqual([59]);
    expect(zombieChildren(99, root)).toEqual([]);
  });

  it('returns null where procfs is unavailable', () => {
    expect(zombieChildren(1, path.join(root, 'missing'))).toBeNull();
  });

  it('warns when running as PID 1 and when zombies are present', () => {
    fakeProc(root, [
      { pid: 1, comm: 'node', state: 'S', ppid: 0 },
      { pid: 20, comm: 'node', state: 'Z', ppid: 1 },
    ]);
    const { logger, lines } = captureLogger();
    const stop = startProcessWatchdog(logger, { procRoot: root, pid: 1 });
    stop();
    expect(lines.some((l) => /PID 1 without an init/.test(l.msg))).toBe(true);
    expect(lines.find((l) => /zombie/.test(l.msg))).toMatchObject({ count: 1 });
  });

  it('stays quiet under an init with no zombies', () => {
    fakeProc(root, [{ pid: 7, comm: 'node', state: 'S', ppid: 1 }]);
    const { logger, lines } = captureLogger();
    startProcessWatchdog(logger, { procRoot: root, pid: 7 })();
    expect(lines).toEqual([]);
  });

  // On Linux, prove against the real kernel: an exited child we never reap shows up as a zombie.
  it.runIf(process.platform === 'linux')('detects a real unreaped child on Linux', async () => {
    const { spawn } = await import('node:child_process');
    // `sh` forks `true` and execs sleep, so `true` exits as an unreaped zombie child of the sleep.
    const child = spawn('sh', ['-c', 'true & exec sleep 5'], { stdio: 'ignore' });
    try {
      let zombies: number[] | null = [];
      for (let i = 0; i < 50 && !zombies?.length; i++) {
        await new Promise((r) => setTimeout(r, 20));
        zombies = zombieChildren(child.pid!);
      }
      expect(zombies?.length).toBe(1);
    } finally {
      child.kill('SIGKILL');
    }
  });
});
