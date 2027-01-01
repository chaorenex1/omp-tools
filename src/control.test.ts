import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createControl } from './control';
import { target } from './mise';
import { registry, view } from './registry';
import { readCatalog, selectPackages } from './catalog';

test('cold status, disabled groups and AST discovery never prepare mise or execute PATH tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omp cold '));
  const pm = createControl(root, console.warn, { PATH: '', OMP_PM_AUTO_INSTALL: '0' });
  const query = (...argv: string[]) => pm.execute(argv, root);
  try {
    const summary = await pm.summary();
    expect(summary).toContain('quality-');
    expect(summary).toContain('Automatic installs disabled');
    expect(summary).not.toContain('pm ensure');
    const ts = await query('capabilities', '.TS');
    expect(ts).toMatchObject({ topic: 'typescript', capabilities: { parser: { prepare: 'pm lang install typescript parser' } } });
    expect(JSON.stringify(ts)).not.toContain('pm ensure');
    expect(await query('search', 'cyclomatic')).toContainEqual(expect.objectContaining({ id: 'lizard' }));
    const groups = await query('groups') as { name: string }[];
    expect(groups.map(group => group.name)).not.toContain('lizard');
    expect(summary).not.toContain('cyclomatic');
    expect(await query('help', 'refactor')).toMatchObject({ topic: 'refactor', preview: { action: 'refactor' } });
    expect(await query('--help')).toEqual(await query('help'));
    expect(await query('list', 'quality')).toContainEqual(expect.objectContaining({ id: 'lizard', status: 'disabled' }));
    expect(await query('search', 'ast_edit')).toContainEqual(expect.objectContaining({ kind: 'builtin' }));
    expect(await query('which', 'difft')).toMatchObject({ name: 'difftastic', commands: ['difft'] });
    expect(await query('info', 'skillshare')).toMatchObject({
      id: 'github:runkids/skillshare', commands: ['skillshare'], status: 'disabled', groups: ['extra'],
    });
    expect(await query('info', 'gh')).toMatchObject({
      id: 'aqua:cli/cli', commands: ['gh'], status: 'disabled', groups: ['extra'],
    });
    expect(await query('info', 'wrangler')).toMatchObject({
      id: 'wrangler', commands: ['wrangler'], status: 'disabled', groups: ['extra'],
    });
    expect(await query('ast', 'info', 'rs')).toMatchObject({ name: 'rust', installed: false });
    expect(await query('ast', 'installed')).toEqual([]);
    expect(await query('lang', 'info', '.TS')).toMatchObject({
      name: 'typescript', formatter: 'biome',
      capabilities: { runtime: ['node', 'typescript'], lsp: ['typescript-language-server'] }
    });
    const js = await query('lang', 'ensure', 'tsx', 'lsp', '--dry-run') as { packages: string[] };
    expect(js.packages.sort()).toEqual(['node', 'typescript', 'typescript-language-server']);
    expect(await query('lang', 'install', 'py', 'format', 'lint', '--dry-run')).toMatchObject({ packages: ['aqua:astral-sh/ruff'] });
    expect(await query('lang', 'ensure', 'python', 'lsp=basedpyright', '--dry-run')).toMatchObject({ packages: ['basedpyright'] });
    expect(await query('lang', 'ensure', 'go', 'format', '--dry-run')).toMatchObject({ packages: ['go'] });
    expect(await query('lang', 'doctor', 'ts', 'lsp')).toMatchObject({ ok: false });
    expect(await query('lang', 'ensure', 'ts', 'refactor', '--dry-run')).toMatchObject({ packages: ['ts-morph'] });
    await expect(query('lang', 'install', 'ts', 'lsp=pyright')).rejects.toThrow('Unknown LSP');
    await expect(query('lang', 'ensure', 'rs', 'lint')).rejects.toThrow('Unknown capability');
    expect(await query('ast', 'doctor', 'typescript')).toContainEqual(expect.objectContaining({ js: 'not-installed' }));
    expect(await query()).toMatchObject({ state: 'not-installed' });
    expect(existsSync(join(root, target.id))).toBe(false);
    await expect(query('ensure', 'ruff')).rejects.toThrow('pm install ruff');
    for (const command of ['skillshare', 'gh', 'wrangler']) {
      await expect(query('run', command, '--version')).rejects.toThrow(`pm install ${command}`);
    }
    await expect(query('lang', 'ensure', 'python', 'format')).rejects.toThrow('disabled');
    await expect(query('ast', 'install', 'invalid')).rejects.toThrow('Unknown AST');
    await expect(query('install', 'unknown')).rejects.toThrow('Unknown PM');
    expect(await query('remove', '--dry-run', 'diff')).toMatchObject({ selected: { excluded: ['diff'] } });
    expect(await query('status')).toMatchObject({ state: 'not-installed', selection: { excluded: [] } });
    expect(existsSync(join(root, target.id, 'mise'))).toBe(false);
  } finally { await pm.close(); await rm(root, { force: true, recursive: true }); }
});

test('selecting Wrangler pulls in Node but not GitHub CLI or the rest of extra', async () => {
  const catalog = readCatalog(await readFile(join(import.meta.dir, '..', 'mise.toml'), 'utf8'));
  const tools = selectPackages(catalog, { groups: [], packages: ['wrangler'], excluded: [] });
  expect(tools.binaries.get('node')).toEqual(['node']);
  expect(tools.packageCommands.get('wrangler')).toEqual(['wrangler']);
  expect(tools.binaries.has('aqua:cli/cli')).toBe(false);
  expect(tools.binaries.has('github:runkids/skillshare')).toBe(false);
});

test('clean and gc never follow a storage link outside a relative PM root', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'pm-link-'));
  const root = join(temp, 'pm');
  const home = join(root, target.id);
  const pm = createControl(relative(process.cwd(), root), console.warn);
  try {
    const external = join(temp, 'external');
    const file = join(external, 'g-Safe12', 'owned');
    await mkdir(join(external, 'g-Safe12'), { recursive: true });
    await writeFile(file, 'protected');
    await mkdir(home, { recursive: true });
    for (const dir of ['cache', 'javascript']) await symlink(external, join(home, dir), process.platform === 'win32' ? 'junction' : 'dir');
    for (const action of ['gc', 'clean']) {
      expect(await pm.execute([action], temp)).toMatchObject({ paths: [] });
      expect(await readFile(file, 'utf8')).toBe('protected');
    }
  } finally { await pm.close(); await rm(temp, { force: true, recursive: true }); }
});

test('Windows ARM64 keeps shfmt and unavailable dynamic languages discoverable', async () => {
  const manifest = join(import.meta.dir, '..', 'mise.toml');
  const text = await readFile(manifest, 'utf8');
  const data = registry(text);
  data.catalog = readCatalog(text, 'windows-arm64');
  const win = view(data, {}, tmpdir(), manifest);
  expect(win.query('info', ['shfmt'])).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('windows-arm64') });
  expect(win.ast('python')[0].js).toBe('unsupported');
  expect(win.ast('ts')[0].js).toBe('not-installed');
});
