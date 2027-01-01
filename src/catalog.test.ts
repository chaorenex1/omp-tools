import { expect, test } from 'bun:test';
import { readCatalog, resolveItem, selectPackages } from './catalog';

const manifest = `
[tools]
uv = "latest"
python = "3"
bun = "latest"
archive = "1"
"aqua:Wilfred/difftastic" = "0.72.0"
"aqua:mvdan/sh" = { version = "3.15.0", os = ["windows/x64", "macos", "linux"] }
"github:org/checker" = "1"
[vars]
omp_groups = "quality quality"
omp_group_code = "sh detector @demo/shared"
omp_group_quality = "github:org/checker detector @demo/shared"
omp_group_grammars = "@demo/grammar"
omp_desc_quality = "Quality checks"
omp_desc_difftastic = "Structural diffs"
omp_cap_inspect = "archive difftastic detector"
omp_cap_code = "sh @demo/grammar"
omp_builtin_code = "ast_grep ast_edit lsp"
omp_builtin_inspect = "lsp lsp"
omp_desc_ast_grep = "Structural search"
omp_ast_typescript = ""
omp_ast_demo = "@demo/grammar @demo/grammar"
omp_exe_difftastic = "difft"
omp_exe_sh = "shfmt"
omp_exe_archive = "pack unpack pack"
omp_exe_archive_windows = "winpack"
omp_skip_macos = "archive"
omp_skip_musl = "detector"
omp_skip_linux_arm64_musl = "aqua:mvdan/sh"
omp_python = """
# requirements keep their exact constraints
base-py[extra]>=3,<4; python_version >= "3.12"
detector==1
"""
omp_javascript = """
base-js@2
@demo/shared@^1.2.0
@demo/grammar@3
"""
omp_bundle = "@demo/grammar @demo/shared base-js @demo/shared not-declared"
`;

const formatter = 'aqua:mvdan/sh';
const checker = 'github:org/checker';
const basePython = 'base-py[extra]>=3,<4; python_version >= "3.12"';

test('offline lookup finds inactive groups, package metadata and every builtin command', () => {
  const catalog = readCatalog(manifest, 'windows-x64');
  expect(catalog.groups.quality).toBe('Quality checks');
  expect(catalog.groups.grammars).toBe('');
  expect(catalog.groups).not.toHaveProperty('inspect');
  expect(resolveItem(catalog, 'difft')).toEqual({
    id: 'aqua:Wilfred/difftastic', kind: 'binary', name: 'difftastic', commands: ['difft'],
    groups: [], capabilities: ['inspect'], version: '0.72.0', description: 'Structural diffs',
  });
  expect(resolveItem(catalog, 'difftastic').id).toBe('aqua:Wilfred/difftastic');
  expect(resolveItem(catalog, formatter).commands).toEqual(['shfmt']);
  expect(resolveItem(catalog, '@demo/grammar')).toMatchObject({
    kind: 'javascript', commands: [], groups: ['grammars'], capabilities: ['code'],
  });
  expect(resolveItem(catalog, 'builtin:ast_grep')).toMatchObject({
    kind: 'builtin', name: 'ast_grep', commands: ['ast_grep'], capabilities: ['code'], description: 'Structural search',
  });
  expect(resolveItem(catalog, 'ast_edit').id).toBe('builtin:ast_edit');
  expect(resolveItem(catalog, 'lsp').capabilities).toEqual(['code', 'inspect']);
  expect(catalog.languages).toEqual({ typescript: [], demo: ['@demo/grammar'] });
  const selected = selectPackages(catalog);
  expect([...selected.binaries.keys()]).toEqual(['uv', 'python', 'bun', 'archive', 'aqua:Wilfred/difftastic', checker]);
  expect(selected.disabled).toEqual([formatter]);
  expect(selected.groups).toEqual(['quality']);
  expect(selected.binaries.get('archive')).toEqual(['winpack']);
  expect(selected.python).toEqual([basePython, 'detector==1']);
  expect(selected.javascript).toEqual({ 'base-js': '2', '@demo/shared': '^1.2.0' });
  expect(selected.bundle).toEqual(['@demo/shared', 'base-js']);
});

test('selection replaces defaults and unions groups with explicit packages before exclusions', () => {
  const catalog = readCatalog(manifest, 'linux-x64');
  const both = selectPackages(catalog, { groups: ['code', 'quality', 'code'], packages: [checker, '@demo/shared'], excluded: [] });
  expect(both.groups).toEqual(['code', 'quality']);
  expect(both.binaries.has(formatter)).toBe(true);
  expect(both.binaries.has(checker)).toBe(true);
  expect(both.python).toEqual([basePython, 'detector==1']);
  expect(both.bundle).toEqual(['@demo/shared', 'base-js']);

  const code = selectPackages(catalog, { groups: ['code'], packages: [], excluded: [] });
  expect(code.disabled).toEqual([checker]);
  expect(code.python).toEqual([basePython, 'detector==1']);
  expect(code.javascript['@demo/shared']).toBe('^1.2.0');

  const explicit = selectPackages(catalog, {
    groups: [], packages: [checker, checker, '@demo/grammar', '@demo/shared', 'detector'],
    excluded: ['detector', '@demo/shared', 'archive'],
  });
  expect(explicit.binaries.has(checker)).toBe(true);
  expect(explicit.binaries.has(formatter)).toBe(false);
  expect(explicit.disabled).toEqual(['archive', formatter]);
  expect(explicit.python).toEqual([basePython]);
  expect(explicit.javascript).toEqual({ 'base-js': '2', '@demo/grammar': '3' });
  expect(explicit.bundle).toEqual(['@demo/grammar', 'base-js']);
  expect(selectPackages(catalog).groups).toEqual(['quality']);
});

test('platform exclusions remain visible and cannot be bypassed by explicit selection', () => {
  const selection = { groups: ['code'], packages: [formatter, 'detector'], excluded: [] };
  const windows = readCatalog(manifest, 'windows-arm64');
  expect(resolveItem(windows, 'shfmt').reason).toContain('windows-arm64');
  expect(resolveItem(windows, 'shfmt').reason).toContain('windows/x64');
  expect(selectPackages(windows, selection).disabled).toContain(formatter);

  const musl = readCatalog(manifest, 'linux-arm64-musl');
  expect(resolveItem(musl, formatter).reason).toContain('omp_skip_linux_arm64_musl');
  expect(resolveItem(musl, 'detector').reason).toContain('omp_skip_musl');
  expect(selectPackages(musl, selection).disabled).toContain(formatter);
  expect(selectPackages(musl, selection).python).toEqual([basePython]);
  const x64 = selectPackages(readCatalog(manifest, 'linux-x64-musl'), selection);
  expect(x64.binaries.has(formatter)).toBe(true);
  expect(x64.binaries.get('archive')).toEqual(['pack', 'unpack']);

  const macos = readCatalog(manifest, 'macos-arm64');
  expect(resolveItem(macos, 'archive').reason).toContain('omp_skip_macos');
  expect(selectPackages(macos, selection).binaries.has(formatter)).toBe(true);
});

test('lookup refuses ambiguous aliases while full IDs remain usable', () => {
  const catalog = readCatalog(`
[tools]
"aqua:one/tool" = "1"
"github:two/tool" = "2"
[vars]
omp_exe_tool = "shared"
`, 'linux-x64');
  for (const query of ['tool', 'shared']) {
    expect(() => resolveItem(catalog, query)).toThrow(/Ambiguous.*aqua:one\/tool.*github:two\/tool/);
  }
  expect(resolveItem(catalog, 'github:two/tool').version).toBe('2');
  expect(() => resolveItem(catalog, 'missing')).toThrow(/Unknown PM package missing/);
});

test('selection accepts declared package IDs only and protects base runtimes', () => {
  const catalog = readCatalog(manifest, 'linux-x64');
  const none = { groups: [], packages: [], excluded: [] };
  expect(() => selectPackages(catalog, { ...none, groups: ['inspect'] })).toThrow('unknown PM group inspect');
  expect(() => selectPackages(catalog, { ...none, packages: ['missing'] })).toThrow('Unknown PM package missing');
  expect(() => selectPackages(catalog, { ...none, excluded: ['missing'] })).toThrow('Unknown PM package missing');
  expect(() => selectPackages(catalog, { ...none, packages: ['builtin:lsp'] })).toThrow('built in');
  for (const runtime of ['uv', 'python', 'bun']) {
    expect(() => selectPackages(catalog, { ...none, excluded: [runtime] })).toThrow(`Cannot exclude base runtime ${runtime}`);
  }
});

test('optional and platform-skipped packages still receive manifest validation', () => {
  const fixtures = [
    ['[vars]\nomp_groups = "typo"', 'unknown PM group typo'],
    ['[vars]\nomp_group_unused = "typo"', 'unknown package typo in PM group unused'],
    ['[vars]\nomp_cap_foo = "typo"', 'unknown package typo in PM capability foo'],
    ['[vars]\nomp_ast_test = "typo"', 'unknown package typo for AST language test'],
    ['[vars]\nomp_python = []', 'must be a multiline string'],
    ['[vars]\nomp_python = "--index-url other"', 'Invalid Python requirement'],
    ['[vars]\nomp_python = "Foo_Bar>=1\\nfoo-bar<2"', 'Duplicate Python requirement'],
    ['[vars]\nomp_javascript = "../bad@1"', 'Expected unique npm package@version'],
    ['[vars]\nomp_javascript = "@a/../pkg@2"', 'Expected unique npm package@version'],
    ['[vars]\nomp_javascript = "pkg@1\\npkg@2"\nomp_group_optional = "pkg"\nomp_skip_windows = "pkg"', 'Expected unique npm package@version'],
    ['[tools]\nother = { version = "1", os = [1] }', 'must be a list of systems'],
    ['[tools]\nother = { os = ["linux"] }', 'needs a version'],
    ['[tools]\nother = "1"\n[vars]\nomp_exe_other = " "', 'needs an executable name'],
  ];
  for (const [text, error] of fixtures) expect(() => readCatalog(text, 'windows-x64')).toThrow(error);
  for (const backend of ['conda', 'cargo', 'go']) {
    expect(() => readCatalog(`[tools]\n"${backend}:foo" = "latest"`, 'windows-x64')).toThrow('use a prebuilt backend');
  }
});

test('empty manifests work and omitted configuration does not disable core tools or libraries', () => {
  expect(selectPackages(readCatalog(''))).toEqual({
    binaries: new Map(), disabled: [], python: [], javascript: {}, bundle: [], groups: [], packageCommands: new Map(),
  });
  const toolsOnly = selectPackages(readCatalog('[tools]\nfoo = "1"'));
  expect(toolsOnly.binaries.get('foo')).toEqual(['foo']);
  const librariesOnly = selectPackages(readCatalog('[vars]\nomp_python = "unconstrained"\nomp_javascript = "@demo/lib@1"'));
  expect(librariesOnly.python).toEqual(['unconstrained']);
  expect(librariesOnly.javascript['@demo/lib']).toBe('1');
});

const languageTools = `
[tools]
"github:node/runtime" = { version = "1", os = ["linux", "windows"] }
[vars]
omp_group_lsp = "typescript-language-server basedpyright"
omp_group_toolchain = "typescript runtime"
omp_javascript = "typescript@1\\ntypescript-language-server@1\\n@demo/helper@1"
omp_python = "basedpyright==1"
omp_exe_typescript = "tsc tsserver tsc"
omp_exe_typescript-language-server = "typescript-language-server"
omp_exe_basedpyright = "basedpyright basedpyright-langserver"
omp_exe_basedpyright_windows = "basedpyright-langserver"
"omp_exe_@demo/helper" = "demo-helper"
omp_requires_typescript-language-server = "typescript"
omp_requires_typescript = "runtime"
`;

test('library executable aliases are platform-aware, selectable, and match canonical package names', () => {
  const catalog = readCatalog(languageTools, 'windows-x64');
  expect(resolveItem(catalog, 'tsserver').commands).toEqual(['tsc', 'tsserver']);
  expect(resolveItem(catalog, 'basedpyright-langserver').commands).toEqual(['basedpyright-langserver']);
  expect(resolveItem(catalog, 'demo-helper').id).toBe('@demo/helper');
  expect(selectPackages(catalog).packageCommands).toEqual(new Map([['@demo/helper', ['demo-helper']]]));
  expect(selectPackages(catalog, { groups: ['lsp'], packages: [], excluded: [] }).packageCommands).toEqual(new Map([
    ['typescript', ['tsc', 'tsserver']], ['typescript-language-server', ['typescript-language-server']],
    ['basedpyright', ['basedpyright-langserver']], ['@demo/helper', ['demo-helper']],
  ]));
  expect(resolveItem(readCatalog(languageTools, 'linux-x64'), 'basedpyright').commands)
    .toEqual(['basedpyright', 'basedpyright-langserver']);
  expect(() => readCatalog(languageTools.replace('tsc tsserver tsc', '../tsc'), 'linux-x64')).toThrow('not paths or flags');
});

test('group and individual selection include transitive requirements without enabling other group members', () => {
  const catalog = readCatalog(languageTools, 'linux-x64');
  const explicit = { groups: [], packages: ['typescript-language-server'], excluded: [] };
  expect(catalog.requires).toEqual({
    'typescript-language-server': ['typescript'],
    typescript: ['github:node/runtime'],
  });
  expect(selectPackages(catalog).binaries.has('github:node/runtime')).toBe(false);
  expect(selectPackages(catalog, explicit)).toMatchObject({
    binaries: new Map([['github:node/runtime', ['runtime']]]),
    javascript: { typescript: '1', 'typescript-language-server': '1', '@demo/helper': '1' },
    python: [],
  });
  expect(selectPackages(catalog, { groups: ['lsp'], packages: [], excluded: [] }).binaries.has('github:node/runtime')).toBe(true);
  expect(() => selectPackages(catalog, { ...explicit, excluded: ['typescript'] })).toThrow('requires typescript: explicitly excluded');
  expect(() => selectPackages(readCatalog(languageTools, 'macos-x64'), explicit))
    .toThrow('typescript requires github:node/runtime: Not supported on macos-x64');
});

test('requirements reject unknown or ambiguous packages and inactive dependency cycles', () => {
  expect(() => readCatalog(languageTools.replace('"runtime"\n', '"missing"\n'), 'linux-x64')).toThrow('unknown installable package missing');
  expect(() => readCatalog(languageTools.replace('[tools]', '[tools]\n"aqua:example/runtime" = "1"'), 'linux-x64'))
    .toThrow('ambiguous package runtime');
  expect(() => readCatalog(`${languageTools}omp_requires_runtime = "typescript-language-server"\n`, 'linux-x64'))
    .toThrow(/circular PM dependencies: typescript-language-server -> typescript -> github:node\/runtime -> typescript-language-server/);
});
