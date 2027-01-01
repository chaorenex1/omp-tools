import { lstat, mkdir, readdir, readlink, symlink, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { generationName } from './state';

// Eval resolves the project first, then its own managed package root. Never
// write through user links in that root or replace an existing %bun add package.
export async function linkEvalPackages(
  root: string, modules: string | undefined, names: string[], runtimeModules?: string,
) {
  const dest = join(root, 'node_modules');
  const store = modules && dirname(dirname(modules));
  const pending = new Map<string, string>();
  if (modules) for (const name of names) pending.set(name, join(modules, name));
  if (runtimeModules) {
    for (const name of ['omp-pm', 'omp-ast']) pending.set(name, join(runtimeModules, name));
  }
  await mkdir(dest, { recursive: true });
  if (!(await lstat(dest)).isDirectory()) return;

  const blockedScopes = new Set<string>();
  async function reconcile(dir: string, scope = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (!scope && entry.name.startsWith('@')) {
        if (entry.isDirectory()) await reconcile(path, `${entry.name}/`);
        else blockedScopes.add(entry.name);
        continue;
      }
      const name = scope + entry.name;
      if (store && entry.isSymbolicLink()) {
        const target = resolve(dir, await readlink(path));
        const parts = relative(store, target).split(/[\\/]/);
        const desired = pending.get(name);
        if (generationName.test(parts[0]) && parts[1] === 'node_modules' && parts.slice(2).join('/') === name &&
            (!desired || relative(desired, target))) {
          await unlink(path);
          continue;
        }
      }
      pending.delete(name);
    }
  }
  await reconcile(dest);
  for (const [name, target] of pending) {
    const link = join(dest, name);
    if (name.startsWith('@')) {
      if (blockedScopes.has(name.split('/', 1)[0])) continue;
      await mkdir(dirname(link), { recursive: true });
    }
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
}
