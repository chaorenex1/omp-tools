import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import type { Selection } from '../src/catalog';
import { createControl } from '../src/control';
import type { Manager } from '../src/pm';

type Status = { active?: Manager['status']; previous?: Manager['status']; selection: Selection; failure?: string };
type Collection = { paths: string[]; skipped: string[] };
const root = await realpath(await mkdtemp(join(tmpdir(), 'omp recovery ')));
const manifest = join(root, 'fixture.toml');
const open = () => createControl(root, console.warn, process.env, manifest);
const work = open(), first = open(), second = open(), collector = open();
const execute = (...argv: string[]) => work.execute(argv, root);
const status = async (session = work) => await session.execute(['status'], root) as Status;
const doctor = async () => await execute('doctor') as { ok: boolean; issues: string[] };
const dirs = ({ venv, modules, native }: Manager['status']) => [venv, dirname(modules), ...(native ? [native] : [])];
const base = { groups: ['base'], packages: [], excluded: [] };
const original = { python: '0.11.2', js: '3.1.0' };
const upgrade = { python: '0.12.0', js: '3.1.1' };
const latest = { python: '0.12.1', js: '3.1.3' };

function configure({ python, js }: typeof original) {
  return writeFile(manifest, `[tools]
uv = "latest"
python = "3"
bun = "latest"
[vars]
omp_groups = "base"
omp_group_base = "pathspec"
omp_group_demo = "pathspec six picomatch"
omp_python = """
pathspec==${python}
six==1.17.0
colorama==0.4.6; python_version < "3"
"""
omp_javascript = """
fast-deep-equal@${js}
picomatch@4.0.4
"""
`);
}

async function verify(pm: Manager, versions: typeof original, demo = false) {
  const python = await pm.run(['python', '-I', '-c', `
import pathspec, importlib.util
from importlib.metadata import version
${demo ? 'import six' : 'assert importlib.util.find_spec("six") is None'}
print(version('pathspec'))`], root);
  assert.equal(python.stdout.trim(), versions.python);
  const js = await pm.run(['bun', '--no-install', '-e', `
    if (!require('fast-deep-equal')([1], [1])) process.exit(1);
    ${demo ? "if (!require('picomatch')('*.ts')('a.ts')) process.exit(1);" : ''}
    console.log(require('fast-deep-equal/package.json').version)`], dirname(pm.status.modules));
  assert.equal(js.stdout.trim(), versions.js);
  assert.equal(Object.hasOwn(pm.status.javascript, 'picomatch'), demo);
}

async function collect(orphan: Manager, ...protectedManagers: Manager[]) {
  const plan = await collector.execute(['gc', '--dry-run'], root) as Collection;
  const protectedPaths = new Set(protectedManagers.flatMap(pm => dirs(pm.status)));
  const released = dirs(orphan.status).filter(path => !protectedPaths.has(path));
  assert.ok(released.length, 'Expected an unreferenced generation');
  for (const path of released) assert.ok(plan.paths.includes(path), `Not reclaimed: ${path}`);
  for (const path of protectedPaths) {
    assert.ok(!plan.paths.includes(path), `Still referenced: ${path}`);
    assert.ok(plan.skipped.includes(path), `Not listed as protected: ${path}`);
  }
  for (const path of plan.paths) assert.ok((await realpath(path)).startsWith(root + sep), path);
  const result = await collector.execute(['gc'], root) as Collection;
  assert.deepEqual(result.paths.sort(), plan.paths.sort());
  assert.deepEqual(result.skipped.sort(), plan.skipped.sort());
  for (const path of result.paths) await assert.rejects(access(path), { code: 'ENOENT' });
  for (const pm of protectedManagers) {
    for (const path of dirs(pm.status)) await access(path);
    for (const tool of Object.values(pm.status.tools)) if (tool?.source === 'system') await access(tool.path);
  }
  console.log('gc', result.paths, 'skipped', result.skipped);
}

try {
  await configure(original);
  const cold = await status();
  assert.equal(cold.active, undefined);
  assert.deepEqual(cold.selection, base);
  const installs = await Promise.allSettled([work, first].map(session =>
    session.execute(['install', '--group', 'demo'], root)));
  for (const result of installs) if (result.status === 'rejected') throw result.reason;
  const demo = await first.ready();
  const installed = await status();
  assert.deepEqual(installed.selection.groups, ['base', 'demo']);
  assert.equal(installed.previous, undefined, 'Concurrent cold installs published two generations');
  assert.ok(installed.active);
  assert.deepEqual(dirs(installed.active), dirs(demo.status));
  // Detect racing preparations even if one publisher overwrote the other without leaving a previous record.
  const native = demo.status.native;
  if (native) {
    const entries = await readdir(dirname(native), { withFileTypes: true });
    assert.deepEqual(entries.filter(entry => entry.isDirectory()).map(entry => entry.name), [basename(native)]);
  }
  await verify(demo, original, true);

  await execute('remove', '--group', 'demo');
  assert.deepEqual((await status()).selection, base);
  await verify(await work.ready(), original);
  await assert.rejects(execute('ensure', 'not-in-this-catalog'), /unknown/i);
  const before = await work.current();
  assert.ok(before);
  await before.run(['pm', 'ensure', 'six'], root);
  const temporary = await status(first);
  assert.deepEqual(temporary.selection, base);
  assert.ok(temporary.active);
  assert.ok(temporary.active.python.includes('six==1.17.0'));
  assert.ok(!Object.hasOwn(temporary.active.javascript, 'picomatch'));
  const run = await execute('run', 'python', '-I', '-c', 'import six; print(six.__version__)') as { stdout: string };
  assert.equal(run.stdout.trim(), '1.17.0');
  await execute('sync');
  const synced = await work.ready();
  await verify(synced, original);
  console.log('Concurrent install, shared dependency, temporary ensure and sync', dirs(synced.status));

  const healthy = await doctor();
  assert.ok(healthy.ok, healthy.issues.join('\n'));
  const manual = createControl(root, console.warn, { ...process.env, OMP_PM_AUTO_INSTALL: '0' }, manifest);
  try {
    await manual.execute(['ensure', 'pathspec'], root);
    await assert.rejects(manual.execute(['ensure', 'six'], root), /disabled/);
  } finally { await manual.close(); }
  const victim = join(synced.status.modules, 'fast-deep-equal');
  assert.ok((await realpath(victim)).startsWith(root + sep), victim);
  await rm(victim, { recursive: true });
  const broken = await doctor();
  assert.equal(broken.ok, false);
  assert.match(broken.issues.join('\n'), /fast-deep-equal/);
  await assert.rejects(access(victim), { code: 'ENOENT' });
  await execute('repair');
  const fixed = await doctor();
  assert.ok(fixed.ok, fixed.issues.join('\n'));
  const repaired = await second.ready();
  await verify(repaired, original);
  await configure(upgrade);
  await execute('update');
  const updated = await work.ready();
  await verify(updated, upgrade);
  await execute('rollback');
  const restored = await status();
  assert.ok(restored.active && restored.previous);
  assert.deepEqual(dirs(restored.active), dirs(repaired.status));
  assert.deepEqual(dirs(restored.previous), dirs(updated.status));
  await configure(original);
  await verify(await work.ready(), original);
  console.log('Doctor, repair and rollback', broken.issues, dirs(restored.active));

  // Contradictory constraints fail even with a warm package cache.
  await configure({ ...original, python: '0.12.0,==0.12.1' });
  await assert.rejects(execute('update'), /pathspec/i);
  const failed = await status();
  assert.match(failed.failure ?? '', /pathspec/i);
  assert.deepEqual(failed.active, restored.active);
  assert.deepEqual(failed.previous, restored.previous);
  assert.deepEqual(failed.selection, base);
  const fallback = await work.current();
  assert.ok(fallback);
  await verify(fallback, original);
  await configure(original);
  const cancel = new AbortController();
  const pending = work.execute(['install', '--group', 'demo'], root, cancel.signal);
  cancel.abort();
  await assert.rejects(pending, /abort|cancel/i);
  const cancelled = await status();
  assert.deepEqual(cancelled.active, restored.active);
  assert.deepEqual(cancelled.previous, restored.previous);
  assert.deepEqual(cancelled.selection, base);
  console.log('Failed update and cancellation preserved', dirs(restored.active));

  // Push both leased generations beyond the rollback window, then release only the writer.
  await configure(latest);
  await execute('sync');
  const previous = await work.ready();
  await execute('install', '--group', 'demo');
  const active = await work.ready();
  const link = join(root, 'alias');
  await symlink(root, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const alias = createControl(link, console.warn, process.env, manifest);
    const gc = await alias.execute(['gc', '--dry-run'], root) as Collection;
    for (const path of [...dirs(temporary.active), ...dirs(demo.status), ...dirs(active.status)]) {
      assert.ok(!gc.paths.some(candidate => candidate.endsWith(sep + basename(path))), `GC lost leased directory ${path}`);
    }
    await alias.close();
  } finally { await unlink(link); }
  await work.close();
  await collect(updated, demo, repaired, previous, active);
  await verify(demo, original, true);
  await verify(repaired, original);
  await first.close();
  await collect(demo, repaired, previous, active);
  await second.close();
  await collect(repaired, previous, active);
  await verify(previous, latest);
  await verify(active, latest, true);
  await writeFile(manifest, `[tools]\nuv = "latest"\npython = "3"\nbun = "latest"\n`);
  const stale = await execute('status') as { stale: string[] };
  assert.deepEqual(stale.stale, ['base', 'demo']);
  assert.ok((await doctor()).ok);
  await rm(join(active.status.venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'));
  assert.equal((await execute('status') as { state: string }).state, 'broken');
  assert.equal((await execute('which', 'python') as { status: string }).status, 'broken');
  assert.equal((await execute('info', 'python') as { status: string }).status, 'broken');
  assert.equal((await doctor()).ok, false);
} finally {
  await Promise.all([work, first, second, collector].map(session => session.close()));
  await rm(root, { recursive: true, force: true });
}
