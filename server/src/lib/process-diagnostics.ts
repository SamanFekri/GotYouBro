import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from 'pino';

/**
 * PIDs of zombie processes (exited but never reaped) whose parent is `parentPid`, read from Linux
 * procfs. Returns null where procfs isn't available (macOS, Windows).
 *
 * GotYouBro itself never spawns processes, so any zombie child here was *adopted*: when Node runs
 * as PID 1 in a container, the kernel reparents every orphan in the container to it, and Node
 * only reaps children it started itself. Seeing any means the container lacks an init process.
 */
export function zombieChildren(parentPid = process.pid, procRoot = '/proc'): number[] | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return null;
  }
  const zombies: number[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8');
    } catch {
      continue; // the process went away while we were looking
    }
    // "pid (comm) state ppid …": comm may itself contain spaces and parentheses.
    const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (state === 'Z' && Number(ppid) === parentPid) zombies.push(Number(name));
  }
  return zombies;
}

/**
 * Warns at startup if Node is PID 1 (no init to reap orphans) and periodically if zombie children
 * pile up. Cheap: one procfs scan every `intervalMs`; a no-op off Linux. Returns a stop function.
 */
export function startProcessWatchdog(
  logger: Logger,
  { intervalMs = 10 * 60_000, procRoot = '/proc', pid = process.pid }: { intervalMs?: number; procRoot?: string; pid?: number } = {},
): () => void {
  if (pid === 1) {
    logger.warn(
      'Running as PID 1 without an init process: orphaned processes in this container (e.g. from health checks or `docker exec`) will never be reaped. Use the image ENTRYPOINT (tini) or `init: true`.',
    );
  }
  const check = () => {
    const zombies = zombieChildren(pid, procRoot);
    if (zombies?.length) {
      logger.warn({ count: zombies.length, pids: zombies.slice(0, 20) }, 'Unreaped (zombie) child processes detected');
    }
  };
  check();
  const timer = setInterval(check, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
