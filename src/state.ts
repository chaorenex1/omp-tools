import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Manager } from './pm';
import type { Selection } from './catalog';
import type { Installed } from './maintenance';

// Both the old content hashes and mkdtemp candidates can be present after an upgrade.
export const generationName = /^(?:[a-f0-9]{16}|g-[a-zA-Z0-9_-]{6})$/;
export type Generation = {
  key: string; manifestHash: string; selection: Selection; preferences?: Selection;
  status: Manager['status']; environment: Manager['environment'];
  installed: Record<string, Installed>; stamps: (string | null)[];
  manifest: string; locks: { python?: string; javascript?: string };
};
export type State = { active?: Generation; previous?: Generation; failure?: string };

export async function loadState(home: string): Promise<State> {
  try { return JSON.parse(await readFile(join(home, 'state.json'), 'utf8')); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw e; }
}

async function publish(path: string, value: unknown) {
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

export const saveState = (home: string, state: State) => publish(join(home, 'state.json'), state);

function alive(owner: string) {
  const pid = Number(owner.split('-')[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

// Both the standalone Bun CLI and compiled OMP must participate, without an SDK dependency.
export async function withInstallLock<T>(home: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const lock = join(home, 'install.lock');
  const owner = `${process.pid}-${crypto.randomUUID()}`;
  const candidate = join(home, owner);
  await mkdir(candidate, { recursive: true });
  await writeFile(join(candidate, owner), '');
  try {
    const deadline = Date.now() + 1_200_000;
    for (;;) {
      signal?.throwIfAborted();
      try { await rename(candidate, lock); break; }
      catch (e) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code!)) throw e;
        if (Date.now() >= deadline) throw new Error('PM install lock timed out');
        const owners = await readdir(lock).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return []; throw err;
        });
        // Delete only the exact dead owner's marker. A replacement lock is never empty.
        for (const name of owners) if (!alive(name)) await rm(join(lock, name), { force: true });
        if (!owners.some(alive)) await rmdir(lock).catch(() => {});
        await sleep(100, undefined, { signal });
      }
    }
  } finally { await rm(candidate, { force: true, recursive: true }); }
  try { return await action(); }
  finally {
    await unlink(join(lock, owner));
    await rmdir(lock).catch((e: NodeJS.ErrnoException) => {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM'].includes(e.code!)) throw e;
    });
  }
}

export function directories({ venv, modules, native }: Manager['status']) {
  return [venv, dirname(modules), ...(native ? [native] : [])];
}

const leaseName = /^\d+-[a-f0-9-]{36}$/;

export function sessionLease(home: string, parent?: string) {
  const inherited = parent && leaseName.test(parent) && alive(parent);
  const name = inherited ? parent : `${process.pid}-${crypto.randomUUID()}`;
  const file = join(home, 'leases', name);
  const used = new Set<string>();
  const holds = (g: Generation) => directories(g.status).every(d => used.has(d));
  return {
    name, holds,
    // Called under the install lock. A helper must extend the kernel's lease, not its own.
    async retain(g: Generation) {
      if (holds(g)) return;
      await mkdir(dirname(file), { recursive: true });
      const existing = await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return '[]';
        throw e;
      });
      const next = new Set<string>([...JSON.parse(existing), ...directories(g.status)]);
      await publish(file, [...next]);
      for (const d of next) used.add(d);
    },
    async close() {
      if (!inherited) await rm(file, { force: true });
      used.clear();
    },
  };
}

export async function protectedDirs(home: string, state: State, dryRun: boolean) {
  const keep = new Set<string>();
  for (const g of [state.active, state.previous]) if (g) for (const d of directories(g.status)) keep.add(d);
  const dir = join(home, 'leases');
  const directory = await lstat(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  if (directory && !directory.isDirectory()) throw new Error('PM leases directory must not be a link');
  for (const name of await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return []; throw e;
  })) {
    if (!leaseName.test(name)) continue;
    const path = join(dir, name);
    if (!alive(name)) { if (!dryRun) await rm(path, { force: true }); continue; }
    try { for (const d of JSON.parse(await readFile(path, 'utf8'))) keep.add(d); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  return keep;
}
