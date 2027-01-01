import assert from 'node:assert/strict';

const binding = '0.51.4';
const languages = { python: '0.0.7', go: '0.0.7', rust: '0.0.8' };
const minors = [11, 12, 13, 14, 15];
// Platform, wheel tag, N-API optional package suffix, grammar archive suffix.
const targets = [
  ['windows-x64', 'win_amd64', 'win32-x64-msvc', 'Windows-X64'],
  ['windows-arm64', 'win_arm64', 'win32-arm64-msvc', 'Windows-ARM64'],
  ['macos-x64', 'macosx_10_12_x86_64', 'darwin-x64', 'macOS-X64'],
  ['macos-arm64', 'macosx_11_0_arm64', 'darwin-arm64', 'macOS-ARM64'],
  ['linux-x64-glibc', 'manylinux_2_28_x86_64', 'linux-x64-gnu', 'Linux-X64'],
  ['linux-arm64-glibc', 'manylinux_2_28_aarch64', 'linux-arm64-gnu', 'Linux-ARM64'],
  ['linux-x64-musl', 'musllinux_x86_64', 'linux-x64-musl', 'Linux-X64'],
  ['linux-arm64-musl', 'musllinux_aarch64', 'linux-arm64-musl', 'Linux-ARM64'],
] as const;

async function get(url: string) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

async function wheels() {
  const response = await get(`https://pypi.org/pypi/ast-grep-py/${binding}/json`);
  const { urls }: { urls: { filename: string; yanked: boolean }[] } = await response.json();
  return new Set(urls.filter(file => !file.yanked).map(file =>
    file.filename.replace(/musllinux_\d+_\d+_/, 'musllinux_'),
  ));
}

interface Release {
  name: string;
  version: string;
  dist: { tarball: string };
  optionalDependencies?: Record<string, string>;
  main: string;
  os?: string[];
  cpu?: string[];
  libc?: string[];
}

async function npm(name: string, version: string) {
  const url = `https://registry.npmjs.org/@ast-grep/${name}`;
  const release: Release = await (await get(`${url}/${version}`)).json();
  assert.equal(release.name, `@ast-grep/${name}`);
  assert.equal(release.version, version);
  assert.equal(release.dist.tarball, `${url}/-/${name}-${version}.tgz`);
  return release;
}

async function nativePackages() {
  const { optionalDependencies } = await npm('napi', binding);
  assert.ok(optionalDependencies);
  return Promise.all(targets.map(async ([, , suffix]) => {
    const name = `napi-${suffix}`;
    if (optionalDependencies[`@ast-grep/${name}`] !== binding) return '-';
    const pkg = await npm(name, binding);
    const [os, cpu, abi] = suffix.split('-');
    assert.ok(pkg.os?.includes(os) && pkg.cpu?.includes(cpu), name);
    assert.equal(pkg.main, `ast-grep-napi.${suffix}.node`);
    if (os === 'linux') assert.ok(pkg.libc?.includes(abi === 'gnu' ? 'glibc' : 'musl'), name);
    return 'Y';
  }));
}

async function grammar([language, version]: [string, string]) {
  const { dist } = await npm(`lang-${language}`, version);
  const archive = new Bun.Archive(await (await get(dist.tarball)).arrayBuffer());
  const files = await archive.files('package/prebuilds/**');
  return targets.map(([, , , suffix]) => {
    if (!files.get(`package/prebuilds/prebuild-${suffix}/parser.so`)?.size) return '-';
    return suffix.startsWith('Linux-') ? '?' : 'Y';
  });
}

const parsers = Object.entries(languages);
const [wheelNames, napi, grammars] = await Promise.all([
  wheels(), nativePackages(), Promise.all(parsers.map(grammar)),
]);
console.log(`ast-grep-py / @ast-grep/napi ${binding}; ${parsers.map(([name, v]) => `@ast-grep/lang-${name}@${v}`).join(', ')}`);
console.log('Distribution only: Y = published, - = missing, ? = Linux prebuild without libc tag. No install or Eval.');
console.log('CPython GIL wheels: macOS x64 >=10.12, arm64 >=11; manylinux requires glibc >=2.28.');
const columns = [...minors.map(m => `3.${m}`), 'napi', ...Object.keys(languages)];
function row(platform: string, values: string[]) {
  console.log(platform.padEnd(17), values.map((value, i) => value.padStart(columns[i].length)).join(' '));
}
row('platform', columns);
for (const [index, [platform, tag]] of targets.entries()) {
  const python = minors.map(m => wheelNames.has(`ast_grep_py-${binding}-cp3${m}-cp3${m}-${tag}.whl`) ? 'Y' : '-');
  row(platform, [...python, napi[index], ...grammars.map(column => column[index])]);
}
