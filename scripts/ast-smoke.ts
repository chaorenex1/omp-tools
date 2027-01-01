import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createControl } from '../src/control';

export async function astSmoke(control: ReturnType<typeof createControl>, root: string) {
  await control.execute(['sync'], root);
  const pm = await control.ready();
  const { platform, modules } = pm.status;
  if (platform === 'windows-arm64') {
    await assert.rejects(control.execute(['ast', 'install', 'python'], root), /Skipped/);
    console.warn('Unsupported: Python grammar not published for Windows ARM64');
    return;
  }
  assert(!pm.status.groups.includes('code'));
  assert(!pm.status.javascript['@ast-grep/lang-go']);
  assert(!pm.status.javascript['@ast-grep/lang-rust']);
  const run = async (argv: string[]) => {
    const result = await pm.run(argv, root);
    console.log((result.stdout + result.stderr).trim());
  };
  await run(['bun', join(import.meta.dir, 'ast-js-test.js')]);
  await run(['bun', '--no-install', '-e', `
    import assert from 'node:assert/strict';
    import {pm} from 'omp-pm';
    import {parse,ensure} from 'omp-ast';
    assert.equal((await pm('status')).active.modules, process.env.OMP_PM_MODULES);
    await ensure('rust');
    const saved = parse('fn main(){ foo(42); }', 'rust').find('foo($X)');
    await assert.rejects(ensure('not-a-language'));
    await ensure('go');
    assert.equal(parse('package main\\nfunc main(){ foo(77) }', 'go').find('foo($X)').getMatch('X').text(),'77');
    await ensure('rust');
    assert.equal(saved.getMatch('X').text(), '42');
    assert.equal(parse('print(a)', 'py').find('print($X)').getMatch('X').text(),'a');
  `]);
  const active = await control.current();
  assert(active && active.status.modules !== modules);
  assert.equal(active.status.native, pm.status.native);
  const python = join(import.meta.dir, 'ast-py-test.py');
  for (const args of pm.status.python.some(name => name.startsWith('ast-grep-py')) ? [[], ['-S']] : [['-S']]) {
    const test = await active.run(['python', '-B', ...args, python], root);
    console.log(test.stderr.trim());
  }
  const project = join(root, 'edit');
  await mkdir(project, { recursive: true });
  const files = ['one.py','two.py'].map(name => join(project,name));
  for (const file of files) await writeFile(file, 'print(foo(1))\r\n# print(2)\r\n');
  await active.run(['python', '-B', '-c', `
from omp_ast import parse
from omp_workspace import preview, apply
from omp_pm import pm
from pathlib import Path
assert pm('info', 'difftastic')['commands'] == ['difft']
plan = preview('.', lambda src, path: parse(src, 'py').rewrite('print($X)', 'log($X)'), include=lambda p: p.endswith('.py'))
assert plan['count'] == 2
assert apply(plan)['ok']
assert not apply(plan)['ok']
for p in Path('.').glob('*.py'): compile(p.read_bytes(), str(p), 'exec')
`], project);
  for (const file of files) assert.equal(await readFile(file, 'utf8'), 'log(foo(1))\r\n# print(2)\r\n');
  console.log(`${platform}: native/bridge AST and workspace smoke passed (ordinary processes, not OMP Eval)`);
}

if (import.meta.main) {
  const root = process.env.OMP_PM_ROOT;
  if (!root) throw new Error('Set OMP_PM_ROOT to an isolated test directory');
  const pm = createControl(root, console.warn);
  try { await astSmoke(pm, root); } finally { await pm.close(); }
}
