import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { target } from './mise';
import { createControl } from './control';
import { prepare, restoreManager, snapshot, systemTools } from './pm';

const runtime = await systemTools(process.env, tmpdir());
const hasRuntime = Boolean(runtime.uv && runtime.bun && Number(runtime.python?.version.split('.')[1]) >= 11);
const runtimePath = [...new Set(Object.values(runtime).map(t => dirname(t.path)))].join(delimiter);
const base = '[tools]\nuv = "latest"\npython = "3"\nbun = "latest"\n';
const warn = (message: string) => { throw new Error(message); };

async function fixture(run: (root: string, mise: string, manifest: string) => Promise<void>) {
  const temporary = await mkdtemp(join(tmpdir(), 'pm activation '));
  try {
    const root = join(temporary, 'pm');
    const home = join(root, target.id);
    const mise = join(home, 'mise', 'bin', target.exe);
    await mkdir(dirname(mise), { recursive: true });
    await writeFile(join(home, 'last-update-check'), '');
    await run(root, mise, join(temporary, 'manifest.toml'));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

test.skipIf(!hasRuntime)('system executables skip installation and restored PM uses the new session environment', async () => {
  await fixture(async (root, mise, manifest) => {
    await writeFile(mise, 'intentionally not executable');
    await writeFile(manifest, `${base}"aqua:example/system-fixture" = "1"\n[vars]\nomp_exe_system-fixture = "bun"\n`);
    const earlier = join(dirname(root), 'old system');
    const obsolete = join(root, 'previous', 'bin');
    const pm = await prepare(root, warn, {
      ...process.env, PATH: [obsolete, earlier, process.env.PATH].join(delimiter), NODE_PATH: earlier,
      UV_CACHE_DIR: join(dirname(root), 'uv-cache'), OLD_SESSION: 'private value', MISE_TOKEN: 'private value',
    }, { manifest });
    expect(pm.status.binaries.bun).toBe(pm.status.tools.bun?.path as string);
    expect(pm.status.versions).toEqual({});
    const saved = JSON.parse(JSON.stringify(snapshot(pm)));
    expect(JSON.stringify(saved)).not.toContain('private value');
    expect(saved.PATH.split(delimiter)).not.toContain(earlier);
    expect(saved.PATH.split(delimiter)).not.toContain(obsolete);
    const cli = join(dirname(root), 'cli.ts');
    await writeFile(cli, `console.log(JSON.stringify({ argv: Bun.argv.slice(2), fresh: process.env.NEW_SESSION, old: process.env.OLD_SESSION }));`);
    const current = restoreManager(pm.status, { ...saved, OMP_PM_CLI: cli }, {
      ...process.env, PATH: [obsolete, process.env.PATH].join(delimiter), NEW_SESSION: 'fresh',
    });
    expect(current.environment.PATH.split(delimiter)).not.toContain(obsolete);
    const argument = 'literal & with spaces';
    const { stdout } = await current.run(['pm', argument], dirname(root));
    expect(JSON.parse(stdout)).toEqual({ argv: [argument], fresh: 'fresh' });
  });
});

test.skipIf(process.platform !== 'win32')('pm run reuses a Windows npm launcher even with automatic installation disabled', async () => {
  await fixture(async (root) => {
    const cwd = dirname(root);
    await writeFile(join(cwd, 'wrangler.cmd'), '@echo off\r\necho existing %1\r\n');
    const pm = createControl(root, warn, { ...process.env, PATH: cwd, OMP_PM_AUTO_INSTALL: '0' });
    try {
      expect(await pm.execute(['run', 'wrangler', '--version'], cwd)).toMatchObject({
        stdout: expect.stringContaining('existing --version'), stderr: '',
      });
      expect(await pm.current()).toBeUndefined();
    } finally { await pm.close(); }
  });
});

for (const name of ['skillshare', 'wrangler', 'gh']) {
  const missing = hasRuntime && !Bun.which(name, { PATH: runtimePath });
  test.skipIf(!missing)(`${name} installs on first invocation only and a failed command is not retried`, () => firstRun(name));
  test.skipIf(!missing)(`failed ${name} installation leaves the active environment usable`, () => failedInstall(name));
}

async function firstRun(name: string) {
  await fixture(async (root, mise, manifest) => {
    const cwd = dirname(root);
    const local = join(cwd, 'local cli');
    await mkdir(local);
    await writeFile(join(local, 'package.json'), JSON.stringify({
      name, version: '1.0.0', bin: { [name]: 'cli.js' },
    }));
    const log = join(cwd, 'invocations');
    await writeFile(join(local, 'cli.js'), `#!/usr/bin/env node
require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(process.cwd());
if (process.argv[2] === 'fail') process.exit(2);
`);
    await writeFile(mise, 'no native downloads');
    await writeFile(manifest, `${base}[vars]
omp_group_extra = "${name}"
omp_javascript = ${JSON.stringify(`${name}@file:${local.replace(/\\/g, '/')}`)}
omp_exe_${name} = "${name}"
`);
    const system = { ...process.env, PATH: runtimePath, OMP_PM_AUTO_INSTALL: '1', BUN_INSTALL_CACHE_DIR: join(cwd, 'cache') };
    const pm = createControl(root, warn, system, manifest);
    try {
      const env = { ...system, ...await pm.launcher() };
      expect(await pm.current()).toBeUndefined();
      const launch = (arg: string) => {
        const command = process.platform === 'win32'
          ? [process.env.ComSpec!, '/d', '/c', name, arg] : [name, arg];
        return Bun.spawnSync(command, { cwd, env });
      };
      const result = launch('first invocation');
      if (result.exitCode) throw new Error(result.stderr.toString());
      expect(result.stdout.toString().trim()).toBe(cwd);
      const active = (await pm.current())!;
      expect(active.status.groups).toEqual([]);
      expect(Bun.which(name, { PATH: active.environment.PATH })).toBe(active.status.binaries[name]);
      expect(launch('fail').exitCode).toBe(2);
      await pm.execute(['run', name, 'next & last'], cwd);
      expect((await pm.current())?.status.native).toBe(active.status.native);
      expect((await Bun.file(log).text()).trim().split(/\r?\n/).map(line => JSON.parse(line)))
        .toEqual([['first invocation'], ['fail'], ['next & last']]);
      const existing = createControl(join(cwd, 'cold'), warn, {
        ...system, PATH: [dirname(active.status.binaries[name]), runtimePath].join(delimiter),
      }, manifest);
      try {
        expect(Bun.which(name, { PATH: (await existing.launcher()).PATH })).toBe(active.status.binaries[name]);
        expect(await existing.execute(['run', name, '--version'], cwd)).toMatchObject({ stdout: expect.stringContaining(cwd) });
        expect(await existing.current()).toBeUndefined();
      } finally { await existing.close(); }
    } finally { await pm.close(); }
  });
}

async function failedInstall(name: string) {
  await fixture(async (root, mise, manifest) => {
    await writeFile(mise, 'not a working installer');
    await writeFile(manifest, `${base}"github:example/${name}" = "1"\n[vars]\nomp_group_extra = "${name}"\n`);
    const pm = createControl(root, warn, { ...process.env, PATH: runtimePath, OMP_PM_AUTO_INSTALL: '1' }, manifest);
    try {
      const before = await pm.ready();
      await expect(pm.execute(['run', name, '--version'], root)).rejects.toThrow();
      expect((await pm.current())?.status.native).toBe(before.status.native);
      expect(await pm.execute(['run', 'bun', '--version'], root)).toMatchObject({ stdout: expect.stringContaining(runtime.bun!.version) });
    } finally { await pm.close(); }
  });
}

test.skipIf(!hasRuntime)('a forced rebuild is isolated and pinned, and unchanged native selections reuse it', async () => {
  await fixture(async (root, mise, manifest) => {
    const id = 'github:example/activation-fixture';
    await writeFile(manifest, `${base}"${id}" = "latest"\n[vars]\nomp_group_no-native-change = ""\n`);
    const program = `#!/usr/bin/env bun
import { link, mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
if (basename(process.execPath) === 'activation-fixture.exe') {
  console.log('fixture ' + await Bun.file(join(dirname(process.execPath), 'version')).text());
  process.exit(0);
}
const id = ${JSON.stringify(id)};
const config = Bun.TOML.parse(await Bun.file(process.env.MISE_GLOBAL_CONFIG_FILE).text());
const request = config.tools[id];
const version = request === 'latest' ? process.env.PM_FIXTURE_LATEST : request;
const install_path = join(process.env.MISE_DATA_DIR, 'installs', 'fixture', version);
const dir = join(install_path, 'bin');
switch (Bun.argv[2]) {
case 'install':
  if (process.env.PM_FIXTURE_FAIL) process.exit(3);
  await mkdir(dir, { recursive: true });
  if (process.platform === 'win32') {
    await link(process.execPath, join(dir, 'activation-fixture.exe'));
    await writeFile(join(dir, 'version'), version);
  } else {
    await writeFile(join(dir, 'activation-fixture'), '#!/bin/sh\\necho fixture ' + version + '\\n', { mode: 0o755 });
  }
  break;
case 'env': console.log(dir); break;
case 'ls': console.log(JSON.stringify({ [id]: [{ installed: true, active: true, version, install_path }] })); break;
case 'where-private': console.log(process.cwd()); break;
default: process.exit(4);
}
`;
    if (process.platform === 'win32') {
      // execFile needs a real executable here; link that same fixture from each candidate.
      const entry = join(dirname(root), 'mise-fixture.ts');
      await writeFile(entry, program);
      await Bun.build({ target: 'bun', entrypoints: [entry], compile: { outfile: mise } });
    } else await writeFile(mise, program, { mode: 0o755 });
    const cwd = dirname(root);
    const system = { ...process.env, UV_CACHE_DIR: join(cwd, 'uv-cache'), PM_FIXTURE_LATEST: '1.2.3' };
    const first = await prepare(root, warn, system, { manifest });
    expect(first.status.versions).toEqual({ [id]: '1.2.3' });
    expect((await first.run(['mise', 'where-private'], cwd)).stdout.trim()).toBe(first.status.native as string);
    const repair = { manifest, force: true, versions: first.status.versions };
    await expect(prepare(root, warn, { ...system, PM_FIXTURE_FAIL: '1' }, repair)).rejects.toThrow();
    expect((await first.run(['activation-fixture'], cwd)).stdout.trim()).toBe('fixture 1.2.3');

    const inherited = [dirname(first.status.binaries['activation-fixture']), process.env.PATH].join(delimiter);
    const changed = { ...system, PATH: inherited, PM_FIXTURE_LATEST: '9.8.7' };
    const rebuilt = await prepare(root, warn, changed, repair);
    expect(rebuilt.status.native).not.toBe(first.status.native);
    expect((await rebuilt.run(['activation-fixture'], cwd)).stdout.trim()).toBe('fixture 1.2.3');
    expect((await first.run(['activation-fixture'], cwd)).stdout.trim()).toBe('fixture 1.2.3');

    const reused = await prepare(root, warn, { ...changed, PM_FIXTURE_FAIL: '1' }, {
      manifest, reuse: rebuilt.status, selection: { groups: ['no-native-change'], packages: [], excluded: [] },
    });
    expect(reused.status.native).toBe(rebuilt.status.native as string);
    expect(reused.status.binaries).toEqual(rebuilt.status.binaries);
    expect(reused.status.venv).toBe(rebuilt.status.venv);
    expect(reused.status.modules).toBe(rebuilt.status.modules);
    expect(reused.status.groups).toEqual(['no-native-change']);
  });
});

test.skipIf(!hasRuntime)('selected npm and uv commands run from their generation and are visible to child processes on PATH', async () => {
  await fixture(async (root, mise, manifest) => {
    await writeFile(mise, 'intentionally not executable');
    const cwd = dirname(root);
    const local = join(cwd, 'local package');
    await mkdir(local);
    await writeFile(join(local, 'package.json'), JSON.stringify({
      name: 'pm-fixture-js', version: '1.0.0', bin: { 'pm-fixture-js': 'cli.js', 'pm-undeclared-js': 'cli.js' },
    }));
    await writeFile(join(local, 'cli.js'), '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n');
    const wheel = join(cwd, 'pm_fixture_py-1.0.0-py3-none-any.whl');
    const wheelBuilder = Bun.spawnSync([runtime.python!.path, '-I', '-c', `
import sys, zipfile
dist = 'pm_fixture_py-1.0.0.dist-info/'
with zipfile.ZipFile(sys.argv[1], 'w') as wheel:
    wheel.writestr('pm_fixture_py.py', '''import json, os, sys
def main():
    print(json.dumps(dict(argv=sys.argv[1:], prefix=sys.prefix, venv=os.getenv('VIRTUAL_ENV'))))
''')
    wheel.writestr(dist + 'WHEEL', 'Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
    wheel.writestr(dist + 'METADATA', 'Metadata-Version: 2.1\\nName: pm-fixture-py\\nVersion: 1.0.0\\n')
    wheel.writestr(dist + 'entry_points.txt', '[console_scripts]\\npm-fixture-py = pm_fixture_py:main\\n')
    wheel.writestr(dist + 'RECORD', '')
`, wheel]);
    if (wheelBuilder.exitCode) throw new Error(wheelBuilder.stderr.toString());
    await writeFile(manifest, `${base}[vars]
omp_group_cli = "pm-fixture-js pm-fixture-py"
omp_javascript = ${JSON.stringify(`pm-fixture-js@file:${local.replaceAll('\\', '/')}`)}
omp_python = "pm-fixture-py @ ${pathToFileURL(wheel).href}"
omp_exe_pm-fixture-py = "pm-fixture-py"
omp_exe_pm-fixture-js = "pm-fixture-js"
`);
    const system = {
      ...process.env, VIRTUAL_ENV: join(cwd, 'other environment'),
      UV_CACHE_DIR: join(cwd, 'uv-cache'), BUN_INSTALL_CACHE_DIR: join(cwd, 'bun-cache'),
    };
    const defaults = await prepare(root, warn, system, { manifest });
    expect(defaults.status.binaries).not.toHaveProperty('pm-fixture-js');
    expect(defaults.status.binaries).not.toHaveProperty('pm-fixture-py');
    const pm = await prepare(root, warn, system, {
      manifest, selection: { groups: ['cli'], packages: [], excluded: [] }, reuse: defaults.status,
    });
    const npmBin = join(pm.status.modules, '.bin');
    const uvBin = join(pm.status.venv, process.platform === 'win32' ? 'Scripts' : 'bin');
    expect(dirname(pm.status.binaries['pm-fixture-js'])).toBe(npmBin);
    expect(dirname(pm.status.binaries['pm-fixture-py'])).toBe(uvBin);
    expect(pm.status.binaries).not.toHaveProperty('pm-undeclared-js');
    const arg = 'space & "quotes"';
    const active = restoreManager(pm.status, snapshot(pm), { ...system, PATH: '' });
    expect(JSON.parse((await active.run(['pm-fixture-js', arg], cwd)).stdout)).toEqual([arg]);
    expect(JSON.parse((await active.run(['pm-fixture-py', arg], cwd)).stdout))
      .toEqual({ argv: [arg], prefix: pm.status.venv, venv: pm.status.venv });
    const fromPath = (command: string) => active.run(['bun', '-e', `
      const [command, argument] = Bun.argv.slice(1);
      const executable = Bun.which(command);
      if (!executable) throw new Error(command + ' not on PATH');
      const result = Bun.spawnSync([executable, argument]);
      if (result.exitCode) throw new Error(result.stderr.toString());
      console.log(result.stdout.toString().trim());
    `, command, arg], cwd);
    expect(JSON.parse((await fromPath('pm-fixture-js')).stdout)).toEqual([arg]);
    expect(JSON.parse((await fromPath('pm-fixture-py')).stdout))
      .toEqual({ argv: [arg], prefix: pm.status.venv, venv: pm.status.venv });
  });
});

const systemGo = Bun.which('go');
const systemGofmt = Bun.which('gofmt');
test.skipIf(!hasRuntime || !systemGo || !systemGofmt || dirname(systemGo) !== dirname(systemGofmt))(
  'gofmt gets its version from the companion Go installation and still runs as gofmt', async () => {
    await fixture(async (root, mise, manifest) => {
      await writeFile(mise, 'intentionally not executable');
      await writeFile(manifest, `${base}go = "latest"\n[vars]\nomp_exe_go = "go gofmt"\n`);
      const orphan = join(dirname(root), 'orphan bin');
      await mkdir(orphan);
      await writeFile(join(orphan, process.platform === 'win32' ? 'gofmt.exe' : 'gofmt'), 'orphan', { mode: 0o755 });
      const pm = await prepare(root, warn, {
        ...process.env, PATH: [orphan, dirname(systemGo!), process.env.PATH].join(delimiter),
      }, { manifest });
      const version = (await pm.run(['go', 'version'], dirname(root))).stdout.trim();
      expect(pm.status.binaries.gofmt).toBe(systemGofmt!);
      expect(pm.status.systemVersions?.gofmt).toBe(version);
      const file = join(dirname(root), 'fixture.go');
      await writeFile(file, 'package main\nfunc f() {println("test")}\n');
      expect((await pm.run(['gofmt', file], dirname(root))).stdout)
        .toBe('package main\n\nfunc f() { println("test") }\n');
    });
  },
);

test.skipIf(!hasRuntime)('adding a JS package retains the repaired Python environment, not historical caches', async () => {
  await fixture(async (root, mise, manifest) => {
    await writeFile(mise, 'intentionally not executable');
    const cwd = dirname(root);
    const local = join(cwd, 'parser fixture');
    await mkdir(local);
    await writeFile(join(local, 'package.json'), JSON.stringify({ name: 'pm-fixture-parser', version: '1.0.0', main: 'index.js' }));
    await writeFile(join(local, 'index.js'), 'module.exports = 42;');
    await writeFile(manifest, `${base}[vars]
omp_group_parser = "pm-fixture-parser"
omp_javascript = ${JSON.stringify(`pm-fixture-parser@file:${local.replaceAll('\\', '/')}`)}
`);
    const system = { ...process.env, UV_CACHE_DIR: join(cwd, 'uv-cache'), BUN_INSTALL_CACHE_DIR: join(cwd, 'bun-cache') };
    const historical = await prepare(root, warn, system, { manifest });
    const repaired = await prepare(root, warn, system, { manifest, force: true });
    await rm(join(historical.status.venv, 'pyvenv.cfg'));
    const expanded = await prepare(root, warn, system, {
      manifest, reuse: repaired.status, selection: { groups: ['parser'], packages: [], excluded: [] },
    });
    expect(expanded.status.venv).toBe(repaired.status.venv);
    expect(expanded.status.modules).not.toBe(repaired.status.modules);
    const python = await expanded.run(['python', '-I', '-c', 'import sys; print(sys.prefix)'], cwd);
    expect(python.stdout.trim()).toBe(repaired.status.venv);
    const js = await expanded.run(['bun', '--no-install', '-e', 'console.log(require("pm-fixture-parser"))'], dirname(expanded.status.modules));
    expect(js.stdout.trim()).toBe('42');

    const unverified = await prepare(root, warn, system, { manifest });
    expect(unverified.status.venv).not.toBe(historical.status.venv);
    expect(unverified.status.modules).not.toBe(historical.status.modules);
  });
});
