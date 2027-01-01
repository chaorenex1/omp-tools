import assert from 'node:assert/strict';

// Run from any directory: bun scripts/language-platforms.ts. Downloads metadata, not tools.
const { tools, vars } = Bun.TOML.parse(await Bun.file(new URL('../mise.toml', import.meta.url)).text()) as {
  tools: Record<string, string | { version: string; version_prefix?: string }>;
  vars: Record<string, string>;
};
const version = (id: string) => typeof tools[id] === 'string' ? tools[id] : tools[id].version;
function packageVersion(key: 'omp_javascript' | 'omp_python', name: string) {
  const prefix = `${name}${key === 'omp_javascript' ? '@' : '=='}`;
  const entry = vars[key].split('\n').map(line => line.trim()).find(line => line.startsWith(prefix));
  assert.ok(entry, `${key}: expected exact pin for ${name}`);
  const pin = entry.slice(prefix.length).split(';')[0].trim();
  assert.match(pin, /^\d+\.\d+\.\d+$/);
  return pin;
}

const sources = new Set<string>();
async function get(url: string) {
  sources.add(url);
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  assert.ok(response.ok, `${url}: HTTP ${response.status}`);
  return response;
}
async function release(repo: string, tag: string) {
  const { tag_name, assets }: { tag_name: string; assets: { name: string; size: number; state: string }[] } =
    await (await get(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`)).json();
  assert.equal(tag_name, tag);
  return new Set(assets.filter(file => file.state === 'uploaded' && file.size > 0).map(file => file.name));
}
async function checksums(url: string) {
  return new Set((await (await get(url)).text()).split('\n').flatMap(line => {
    const match = /^[0-9a-f]{64}\s+(\S+)\s*$/.exec(line);
    return match ? [match[1]] : [];
  }));
}
async function wheels(name: string, pin: string) {
  const { info, urls }: {
    info: { version: string; requires_dist: string[] | null };
    urls: { filename: string; packagetype: string; yanked: boolean; size: number }[];
  } = await (await get(`https://pypi.org/pypi/${name}/${pin}/json`)).json();
  assert.equal(info.version, pin);
  return {
    pin,
    requires: info.requires_dist ?? [],
    files: urls.filter(file => file.packagetype === 'bdist_wheel' && !file.yanked && file.size > 0)
      .map(file => file.filename),
  };
}
const npmNames = ['pyright', 'typescript', 'typescript-language-server', 'ts-morph'] as const;
async function npm(name: typeof npmNames[number]) {
  const pin = packageVersion('omp_javascript', name);
  const pkg: {
    name: string; version: string; bin?: Record<string, string>; main?: string; os?: string[]; cpu?: string[];
    libc?: string[]; engines?: { node?: string }; devDependencies?: Record<string, string>;
    dist: { tarball: string; integrity: string };
  } = await (await get(`https://registry.npmjs.org/${name}/${pin}`)).json();
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, pin);
  assert.equal(pkg.dist.tarball, `https://registry.npmjs.org/${name}/-/${name}-${pin}.tgz`);
  assert.match(pkg.dist.integrity, /^sha512-/);
  assert.ok(!pkg.os && !pkg.cpu && !pkg.libc, `${name}: npm platform constraints changed`);
  assert.ok(!pkg.engines?.node || Bun.semver.satisfies(version('node'), pkg.engines.node), `${name}: incompatible Node pin`);
  assert.deepEqual(Object.keys(pkg.bin ?? {}).sort(), (vars[`omp_exe_${name}`]?.split(/\s+/) ?? []).sort());
  if (name === 'ts-morph') assert.ok(pkg.main, 'ts-morph: expected a library entry point');
  if (name === 'typescript-language-server') {
    assert.equal(pkg.devDependencies?.typescript, `^${packageVersion('omp_javascript', 'typescript')}`);
  }
  return `${name}@${pin}${pkg.engines?.node ? ` (Node ${pkg.engines.node})` : ''}`;
}

// OMP target, Rust target, Biome suffix, Node suffix, Go suffix, wheel platform tag(s).
const targets = [
  ['windows-x64', 'x86_64-pc-windows-msvc', 'win32-x64.exe', 'win-x64.zip', 'windows-amd64.zip', /win_amd64/],
  ['windows-arm64', 'aarch64-pc-windows-msvc', 'win32-arm64.exe', 'win-arm64.zip', 'windows-arm64.zip', /win_arm64/],
  ['macos-x64', 'x86_64-apple-darwin', 'darwin-x64', 'darwin-x64.tar.gz', 'darwin-amd64.tar.gz', /macosx_\d+_\d+_(x86_64|universal2)/],
  ['macos-arm64', 'aarch64-apple-darwin', 'darwin-arm64', 'darwin-arm64.tar.gz', 'darwin-arm64.tar.gz', /macosx_\d+_\d+_(arm64|universal2)/],
  ['linux-x64', 'x86_64-unknown-linux-gnu', 'linux-x64', 'linux-x64.tar.gz', 'linux-amd64.tar.gz', /manylinux(?:_\d+_\d+|2014)_x86_64/],
  ['linux-arm64', 'aarch64-unknown-linux-gnu', 'linux-arm64', 'linux-arm64.tar.gz', 'linux-arm64.tar.gz', /manylinux(?:_\d+_\d+|2014)_aarch64/],
  ['linux-x64-musl', 'x86_64-unknown-linux-musl', 'linux-x64-musl', 'linux-x64-musl.tar.gz', 'linux-amd64.tar.gz', /musllinux_\d+_\d+_x86_64/],
  ['linux-arm64-musl', 'aarch64-unknown-linux-musl', 'linux-arm64-musl', 'linux-arm64-musl.tar.gz', 'linux-arm64.tar.gz', /musllinux_\d+_\d+_aarch64/],
] as const;
const ruffPin = version('aqua:astral-sh/ruff');
const biome = tools['github:biomejs/biome'];
assert.ok(typeof biome !== 'string' && biome.version_prefix);
const analyzerPin = version('github:rust-lang/rust-analyzer');
const nodePin = version('node');
const goPin = version('go');
const goUrl = 'https://go.dev/dl/?mode=json&include=all';
const goplsTag = 'gopls/v0.25.0';
const rustfmtTag = 'v1.6.0';
const [ruff, biomeAssets, analyzer, node, nodeMusl, go, gopls, rustfmt, basedpyright, bundledNode, libcst, yaml, yamlFt, npmPackages] = await Promise.all([
  release('astral-sh/ruff', ruffPin),
  release('biomejs/biome', biome.version_prefix + biome.version),
  release('rust-lang/rust-analyzer', analyzerPin),
  checksums(`https://nodejs.org/dist/v${nodePin}/SHASUMS256.txt`),
  checksums(`https://unofficial-builds.nodejs.org/download/release/v${nodePin}/SHASUMS256.txt`),
  get(goUrl).then(async response => {
    const releases: { version: string; files: { filename: string; kind: string; sha256: string; size: number }[] }[] = await response.json();
    const selected = releases.find(release => release.version === `go${goPin}`);
    assert.ok(selected, `${goUrl}: go${goPin} not found`);
    return new Set(selected.files.filter(file => file.kind === 'archive' && file.size > 0 && /^[0-9a-f]{64}$/.test(file.sha256))
      .map(file => file.filename));
  }),
  release('golang/tools', goplsTag),
  release('rust-lang/rustfmt', rustfmtTag),
  wheels('basedpyright', packageVersion('omp_python', 'basedpyright')),
  // These releases witness that compatible dependency wheels exist; they are not resolver locks.
  wheels('nodejs-wheel-binaries', '24.19.0'),
  wheels('libcst', packageVersion('omp_python', 'libcst')),
  wheels('PyYAML', '6.0.5'),
  wheels('PyYAML-ft', '8.0.0'),
  Promise.all(npmNames.map(npm)),
]);
assert.ok(basedpyright.requires.includes('nodejs-wheel-binaries>=20.13.1'));
assert.ok(basedpyright.files.includes(`basedpyright-${basedpyright.pin}-py3-none-any.whl`));
assert.deepEqual(libcst.requires.filter(requirement => requirement.toLowerCase().startsWith('pyyaml')), [
  'pyyaml>=5.2; python_version < "3.13"',
  'pyyaml-ft>=8.0.0; python_version == "3.13"',
  'pyyaml>=6.0.3; python_version >= "3.14"',
]);

function hasWheel(files: string[], abi: string, platform: RegExp) {
  return files.some(name => {
    const separator = name.lastIndexOf('-');
    return name.slice(0, separator).endsWith(`-${abi}`) &&
      name.slice(separator + 1, -4).split('.').some(tag => platform.test(tag));
  });
}
function asset(assets: Set<string>, file: string) {
  assert.ok(assets.has(file), `Missing upstream asset ${file}`);
  return 'Y';
}
function skipped(platform: string, name: string) {
  return vars[`omp_skip_${platform.replaceAll('-', '_')}`]?.split(/\s+/).includes(name) ?? false;
}
const rows = targets.map(([id, triple, biomeSuffix, nodeSuffix, goSuffix, platform]) => {
  const windows = id.startsWith('windows');
  const musl = id.endsWith('-musl');
  const ruffFile = `ruff-${triple.replace('-linux-gnu', '-linux-musl')}.${windows ? 'zip' : 'tar.gz'}`;
  const analyzerFile = `rust-analyzer-${triple}.${windows ? 'zip' : 'gz'}`;
  const analyzerSkip = skipped(id, 'rust-analyzer');
  assert.equal(analyzerSkip, !analyzer.has(analyzerFile), `${id}: rust-analyzer skip disagrees with standalone asset`);
  assert.ok(hasWheel(bundledNode.files, 'py2.py3-none', platform), `${id}: no Node wheel for basedpyright`);
  const libcstWheels = [11, 12, 13, 14, 15].map(minor => {
    const abi = `cp3${minor}-cp3${minor}`;
    return hasWheel(libcst.files, abi, platform) && hasWheel((minor === 13 ? yamlFt : yaml).files, abi, platform) ? 'Y' : '-';
  });
  assert.equal(skipped(id, 'libcst'), libcstWheels.every(value => value === '-'), `${id}: LibCST skip disagrees with wheels`);
  assert.deepEqual(libcstWheels, id === 'windows-arm64' ? ['-', 'Y', '-', 'Y', 'Y'] :
    Array<string>(5).fill(skipped(id, 'libcst') ? '-' : 'Y'));
  return [id, asset(ruff, ruffFile), asset(biomeAssets, `biome-${biomeSuffix}`),
    asset(musl ? nodeMusl : node, `node-v${nodePin}-${nodeSuffix}`), asset(go, `go${goPin}.${goSuffix}`),
    analyzerSkip ? '-' : 'Y', 'Y', ...libcstWheels];
});
assert.ok(vars.omp_lang_go.split(/\s+/).includes('lsp=system:gopls'));
assert.equal(gopls.size, 0, `${goplsTag}: re-evaluate system-only gopls (upstream now publishes assets)`);
assert.ok(vars.omp_lang_rust.split(/\s+/).includes('format=system:rustfmt'));
assert.ok(rustfmt.size > 0, `${rustfmtTag}: expected legacy rustfmt assets`);

console.log('Published distributions only: Y = found, - = no compatible artifact in this catalog. No runtime tests.');
console.log('Go and gofmt share one upstream archive per OS/CPU, with no separate musl artifact.');
console.log('Ruff/Aqua selects the musl executable on Linux; mise core Node uses unofficial-builds on musl.');
console.log(`Npm metadata (all targets using the listed Node build): ${npmPackages.join(', ')}.`);
console.log(`gopls ${goplsTag}: no official build; rustfmt ${rustfmtTag}: legacy standalone builds only. Both are system-only.`);
console.log(`Legacy rustfmt standalone artifacts (not managed): ${[...rustfmt].sort().join(', ')}.`);
console.log(`LibCST ${libcst.pin} columns require GIL-enabled CPython plus a compatible YAML wheel; libc and macOS version floors still apply.`);
const header = ['target', 'Ruff', 'Biome', 'Node', 'Go/gofmt', 'rust-analyzer', 'basedpyright', '3.11', '3.12', '3.13', '3.14', '3.15'];
const widths = header.map((label, i) => Math.max(label.length, ...rows.map(row => row[i].length)));
for (const row of [header, ...rows]) console.log(row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd());
console.log('Sources:\n' + [...sources].sort().join('\n'));
