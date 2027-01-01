import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capabilities } from './capabilities';
import { readCatalog } from './catalog';
import { registry, view } from './registry';
import type { State } from './state';

const manifest = join(import.meta.dir, '..', 'mise.toml');
const text = await Bun.file(manifest).text();

function discovery(platform = 'windows-x64', state: State = {}, home = manifest) {
  const data = registry(text);
  data.catalog = readCatalog(text, platform);
  const overview = view(data, state, home, manifest);
  return (...args: string[]) => capabilities(data, overview, args);
}

test('capability index advertises groups, tasks, and language aliases without package details', () => {
  const result = discovery()();
  expect(JSON.stringify(result)).not.toContain('difftastic');
  expect(result).toMatchObject({
    groups: expect.arrayContaining([
      expect.objectContaining({ name: 'compare', optional: false }),
      expect.objectContaining({ name: 'refactor', optional: true, enabled: false }),
    ]),
    languages: expect.arrayContaining([{ name: 'typescript', extensions: ['ts', 'mts', 'cts'] }]),
    topics: expect.arrayContaining([expect.objectContaining({ name: 'ast' }), expect.objectContaining({ name: 'lsp' })]),
  });
});

test('group discovery distinguishes commands from language imports and limits preparation to supported packages', () => {
  const query = discovery('macos-arm64');
  const compare = query('compare');
  expect(compare.topic).toBe('compare');
  expect(compare.tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'difftastic', kind: 'binary', commands: ['difft'], status: 'not-installed',
      prepare: { ensure: 'pm ensure aqua:Wilfred/difftastic', install: 'pm install aqua:Wilfred/difftastic' } }),
    expect.objectContaining({ name: 'pillow', kind: 'python', importName: 'PIL' }),
    expect.objectContaining({ name: 'diff', kind: 'javascript', importName: 'diff' }),
    expect.objectContaining({ name: 'FFmpeg-Builds', status: 'unsupported', reason: expect.stringContaining('macos-arm64') }),
  ]));
  expect(compare.tools?.find(tool => tool.name === 'FFmpeg-Builds')).not.toHaveProperty('prepare');
  const pySpy = query('profile').tools?.find(tool => tool.name === 'py-spy');
  expect(pySpy).toMatchObject({ name: 'py-spy', kind: 'python' });
  expect(pySpy).not.toHaveProperty('importName');
});

test('language extensions resolve to complete profiles including ordered server alternatives', () => {
  const query = discovery();
  const typescript = query('.TS');
  expect(query('mts')).toEqual(typescript);
  expect(typescript).toMatchObject({ topic: 'typescript', capabilities: {
    parser: { js: 'not-installed', python: 'unavailable', prepare: 'pm ast install typescript' },
    runtime: [expect.objectContaining({ id: 'node' }), expect.objectContaining({ id: 'typescript' })],
    format: [expect.objectContaining({ provider: 'biome' })],
    lint: [expect.objectContaining({ provider: 'biome' })],
    lsp: [expect.objectContaining({ id: 'typescript-language-server', status: 'disabled', requires: ['node', 'typescript'] })],
    refactor: [expect.objectContaining({ id: 'ts-morph', importName: 'ts-morph', status: 'disabled' })],
  } });
  expect(query('.pyi')).toMatchObject({ topic: 'python', capabilities: {
    lsp: ['pyright', 'basedpyright', 'ruff'].map(provider => expect.objectContaining({ provider })),
  } });
});

test('system-only roles remain unverified and unsupported parsers and servers have no preparation command', () => {
  const windowsArm = discovery('windows-arm64');
  const go = windowsArm('go');
  expect(JSON.stringify(go)).not.toMatch(/pm (?:ensure|install) gopls|pm ast install go/);
  expect(go).toMatchObject({ topic: 'go', capabilities: {
    format: [expect.objectContaining({ provider: 'gofmt', id: 'go', kind: 'binary', commands: ['go', 'gofmt'] })],
    lsp: [expect.objectContaining({ provider: 'system:gopls', kind: 'system', status: 'unverified', commands: ['gopls'] })],
  } });
  const rust = discovery('linux-arm64-musl')('.RS');
  expect(JSON.stringify(rust)).not.toMatch(/pm (?:ensure|install) github:rust-lang\/rust-analyzer/);
  expect(rust).toMatchObject({ topic: 'rust', capabilities: {
    format: [expect.objectContaining({ provider: 'system:rustfmt', status: 'unverified' })],
    lsp: [expect.objectContaining({ provider: 'rust-analyzer', status: 'unsupported', reason: expect.stringContaining('linux-arm64-musl') })],
  } });
  expect(windowsArm('py')).toMatchObject({ capabilities: { parser: {
    js: 'unsupported', python: 'unavailable', reason: expect.stringContaining('windows-arm64'),
  } } });
});

test('AST and LSP topics distinguish host tools from dedicated refactoring libraries', () => {
  const query = discovery('macos-x64');
  const ast = query('ast');
  expect(ast.topic).toBe('ast');
  expect(ast.tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'builtin', hostTool: 'ast_grep', status: 'unverified' }),
    expect.objectContaining({ kind: 'builtin', hostTool: 'ast_edit' }),
  ]));
  const astEdit = ast.tools?.find(tool => tool.name === 'ast_edit');
  expect(astEdit).toMatchObject({ hostTool: 'ast_edit' });
  expect(astEdit).not.toHaveProperty('commands');
  expect(astEdit).not.toHaveProperty('prepare');
  expect(ast.guidance?.join(' ')).toContain('do not establish symbol identity');
  expect(query('lsp')).toMatchObject({ topic: 'lsp', tools: expect.arrayContaining([
    expect.objectContaining({ kind: 'builtin', hostTool: 'lsp', status: 'unverified' }),
    expect.objectContaining({ name: 'gopls', kind: 'system' }),
  ]) });
  const refactor = query('refactor');
  expect(refactor).toMatchObject({ topic: 'refactor', tools: expect.arrayContaining([
    expect.objectContaining({ name: 'ts-morph', importName: 'ts-morph', status: 'disabled' }),
    expect.objectContaining({ name: 'libcst', importName: 'libcst', status: 'unsupported' }),
  ]) });
  expect(refactor.guidance?.join(' ')).toContain('pm help refactor');
});

test('discovery uses active status records without returning their paths or environment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm capabilities-'));
  try {
    const id = 'aqua:Wilfred/difftastic';
    const binary = join(root, 'difft');
    await writeFile(binary, 'installed');
    const pythonPath = join(root, 'deepdiff-missing');
    const selection = { groups: [], packages: [], excluded: [] };
    const state: State = { active: {
      key: 'generation', manifestHash: 'hash', selection, manifest: text, stamps: [], locks: {},
      environment: { PATH: root },
      status: { platform: 'windows-x64', mise: join(root, 'mise'), manifest, tools: {}, binaries: { difft: binary },
        python: [], javascript: {}, venv: join(root, 'venv'), modules: join(root, 'node_modules'), groups: [] },
      installed: { [id]: { path: binary, version: '0.72.0', source: 'mise' },
        deepdiff: { path: pythonPath, version: '9.0.0', source: 'uv' } },
    } };
    const result = discovery('windows-x64', state, root)('compare');
    expect(result.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, status: 'available' }),
      expect.objectContaining({ id: 'deepdiff', status: 'broken' }),
    ]));
    expect(JSON.stringify(result)).not.toContain(JSON.stringify(root).slice(1, -1));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('capabilities rejects unknown topics and extra arguments', () => {
  const query = discovery();
  expect(() => query('constructor')).toThrow('Unknown PM capability topic');
  expect(() => query('')).toThrow('Unknown PM capability topic');
  expect(() => query('compare', 'ts')).toThrow('Usage: pm capabilities [TOPIC]');
});
