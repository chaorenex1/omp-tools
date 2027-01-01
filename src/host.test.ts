import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkEvalPackages } from './eval-packages';

const linkType = process.platform === 'win32' ? 'junction' : 'dir';

test('Eval can link cold PM helpers without replacing existing user commands or traversing a user scope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm eval host '));
  try {
    const dest = join(root, 'eval', 'node_modules');
    const external = join(root, 'external');
    const modules = join(root, 'javascript', '0000000000000001', 'node_modules');
    const runtime = join(root, 'runtime');
    await Promise.all([
      mkdir(join(dest, 'omp-pm'), { recursive: true }), mkdir(external),
      mkdir(join(modules, '@user', 'new'), { recursive: true }),
      mkdir(join(runtime, 'omp-ast'), { recursive: true }),
    ]);
    await writeFile(join(dest, 'omp-pm', 'index.js'), 'user');
    await writeFile(join(runtime, 'omp-ast', 'index.js'), 'PM AST helper');
    await symlink(external, join(dest, '@user'), linkType);

    await linkEvalPackages(join(root, 'eval'), undefined, [], runtime);
    expect(await readFile(join(dest, 'omp-ast', 'index.js'), 'utf8')).toBe('PM AST helper');
    await linkEvalPackages(join(root, 'eval'), modules, ['@user/new'], runtime);
    expect(await readFile(join(dest, 'omp-pm', 'index.js'), 'utf8')).toBe('user');
    expect(await readdir(external)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Eval does not populate a user-linked node_modules directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm eval host '));
  try {
    const external = join(root, 'external');
    await mkdir(external);
    await symlink(external, join(root, 'node_modules'), linkType);
    await linkEvalPackages(root, undefined, [], join(root, 'runtime'));
    expect(await readdir(external)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
