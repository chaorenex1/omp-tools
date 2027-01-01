import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { miseEnvironment, releaseFor } from './mise';
import { systemTools, versionProbe } from './pm';
import { parsePackages } from './packages';
import { linkEvalPackages } from './eval-packages';

test('manifest accepts scoped npm packages, native os filters and executable overrides', () => {
  const result = parsePackages(`[tools]
"aqua:org/foo" = "2"
other = { version = "1", os = ["freebsd"] }
[vars]
omp_exe_foo = "foo-cli"
omp_python = """# binary wheels
psutil>=6,<8
"""
omp_javascript = "@demo/lib@^1.0.0"`);
  expect([...result.binaries]).toEqual([['aqua:org/foo', ['foo-cli']]]);
  expect(result.python).toEqual(['psutil>=6,<8']);
  expect(result.javascript['@demo/lib']).toBe('^1.0.0');
});

test('optional groups respect architecture, libc and multi-command packages', () => {
  const manifest = `[tools]
"github:org/media" = { version = "1", os = ["windows/x64", "linux"] }
archive = "1"
[vars]
omp_groups = "video"
omp_group_video = "media detector @demo/lib"
omp_skip_musl = "detector"
omp_skip_linux_arm64_musl = "media"
omp_exe_media = "encode probe"
omp_exe_archive_windows = "winzip"
omp_python = "detector>=1"
omp_javascript = "@demo/lib@1"`;
  const windows = parsePackages(manifest, 'windows-x64');
  expect(windows.binaries.get('github:org/media')).toEqual(['encode', 'probe']);
  expect(windows.binaries.get('archive')).toEqual(['winzip']);
  expect(windows.python).toEqual(['detector>=1']);
  expect(windows.javascript['@demo/lib']).toBe('1');
  for (const platform of ['windows-arm64', 'linux-arm64-musl', 'macos-x64']) {
    expect(parsePackages(manifest, platform).disabled).toContain('github:org/media');
  }
  expect(parsePackages(manifest, 'linux-x64-musl').python).toEqual([]);
  const defaults = parsePackages(manifest.replace('= "video"', '= ""'), 'linux-x64');
  expect(defaults.disabled).toContain('github:org/media');
  expect(defaults.python).toEqual([]);
  expect(Object.keys(defaults.javascript)).toEqual([]);
  expect(() => parsePackages(manifest.replace('= "video"', '= "typo"'))).toThrow('unknown PM group');
});

test('unsafe names, duplicate versions, installer flags and conda are refused before installing', () => {
  for (const value of ['../bad@1', 'pkg@1\\npkg@2', '@a/../pkg@2']) {
    expect(() => parsePackages(`[vars]\nomp_javascript = "${value}"`)).toThrow('package@version');
  }
  expect(() => parsePackages('[vars]\nomp_python = "--index-url other"')).toThrow('Python requirement');
  expect(() => parsePackages('[tools]\n"conda:foo" = "latest"')).toThrow('prebuilt');
});

test('eval follows changed and removed PM packages without overwriting user packages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm eval '));
  try {
    const dest = join(root, 'node_modules');
    await mkdir(join(dest, 'owned'), { recursive: true });
    await writeFile(join(dest, 'owned', 'value'), 'user');
    for (const version of ['0000000000000001', 'g-New123']) {
      const modules = join(root, 'javascript', version, 'node_modules');
      await mkdir(join(modules, '@a/pkg'), { recursive: true });
      await writeFile(join(modules, '@a/pkg/value'), version);
      await linkEvalPackages(root, modules, ['@a/pkg', 'owned']);
      expect(await readFile(join(dest, '@a/pkg/value'), 'utf8')).toBe(version);
    }
    await linkEvalPackages(root, join(root, 'javascript', 'g-New123', 'node_modules'), []);
    expect(await Bun.file(join(dest, '@a/pkg/value')).exists()).toBe(false);
    expect(await readFile(join(dest, 'owned/value'), 'utf8')).toBe('user');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const arch of ['x64', 'arm64']) {
  test(`release selection separates Windows, macOS and both Linux ABIs on ${arch}`, () => {
    const releases = [
      releaseFor('win32', arch, false), releaseFor('darwin', arch, false),
      releaseFor('linux', arch, false), releaseFor('linux', arch, true),
    ];
    expect(releases.map(t => t.asset.replace(/^mise-v[\d.]+-/, ''))).toEqual([
      `windows-${arch}.zip`, `macos-${arch}.tar.gz`, `linux-${arch}.tar.gz`, `linux-${arch}-musl.tar.gz`,
    ]);
    expect(releases.map(t => t.exe)).toEqual(['mise.exe', 'mise', 'mise', 'mise']);
    expect(new Set(releases.map(t => t.digest)).size).toBe(4);
  });
}

test('unsupported targets cannot reuse a binary from another architecture', () => {
  expect(() => releaseFor('linux', 's390x', false)).toThrow('linux-s390x');
});

test('version probes distinguish Go launchers from their version providers', () => {
  expect(versionProbe('gofmt')).toEqual({ command: 'go', args: ['version'] });
  expect(versionProbe('gopls')).toEqual({ command: 'gopls', args: ['version'] });
});

test('a stale executable does not mask a usable installation later on PATH', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm broken '));
  try {
    await writeFile(join(dir, process.platform === 'win32' ? 'bun.exe' : 'bun'), 'broken', { mode: 0o755 });
    const PATH = [dir, dirname(process.execPath)].join(delimiter);
    const tools = await systemTools({ ...process.env, PATH }, dir);
    expect(tools.bun?.path).toBe(process.execPath);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test.skipIf(process.platform === 'win32')('a python3-only PATH does not require python', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm python '));
  try {
    await writeFile(join(dir, 'python3'), '#!/bin/sh\necho "Python 3.9.1" >&2\n', { mode: 0o755 });
    const tools = await systemTools({ PATH: dir }, dir);
    expect(tools.python).toEqual({ path: join(dir, 'python3'), version: 'Python 3.9.1', source: 'system' });
  } finally {
    await rm(dir, { recursive: true });
  }
});

test.skipIf(process.platform !== 'win32')('Windows Path is normalized before invoking mise', () => {
  const env = miseEnvironment('private', 'list.toml', { Path: 'C:\\tools;D:\\Apps' });
  expect(env.PATH).toBe('C:\\tools;D:\\Apps');
  expect(env).not.toHaveProperty('Path');
});

test('a runnable Bun on PATH is reused without checking for a newer release', async () => {
  const tools = await systemTools({ ...process.env, PATH: dirname(process.execPath) }, tmpdir());
  expect(tools.bun?.source).toBe('system');
  expect(tools.bun?.version).toBe(Bun.version);
});

test('missing tools and a broken Python launcher do not prevent installation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omp pm '));
  try {
    await writeFile(join(dir, process.platform === 'win32' ? 'python.exe' : 'python'), 'not an interpreter', { mode: 0o755 });
    expect(await systemTools({ ...process.env, PATH: dir }, dir)).toEqual({});
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('ambient mise settings cannot redirect installs or disable missing tools', () => {
  const env = miseEnvironment('private', 'list.toml', {
    MISE_INSTALLS_DIR: 'other', MISE_DISABLE_TOOLS: 'python', MISE_GLOBAL_CONFIG_FILE: 'project.toml',
    MISE_SELF_UPDATE_REPOSITORY: 'other', PATH: 'bin',
  });
  expect(env.MISE_GLOBAL_CONFIG_FILE).toBe('list.toml');
  expect(env.MISE_DATA_DIR).toBe(join('private', 'data'));
  expect(env).not.toHaveProperty('MISE_INSTALLS_DIR');
  expect(env).not.toHaveProperty('MISE_DISABLE_TOOLS');
  expect(env).not.toHaveProperty('MISE_SELF_UPDATE_REPOSITORY');
  expect(env.PATH).toBe('bin');
});
