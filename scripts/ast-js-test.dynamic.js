import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { detect, ensure, languages, parse } from '../runtime/omp-ast/index.js';

const script = fileURLToPath(import.meta.url);

export function testDynamicLanguages(modules) {
  const root = mkdtempSync(join(tmpdir(), 'omp-ast-js-generations-'));
  try {
    for (const [name, language] of [['base'], ['go', 'go'], ['rust', 'rust'], ['broken', 'rust']]) {
      const target = join(root, name, 'node_modules');
      const packages = ['@ast-grep/napi', '@ast-grep/setup-lang', '@ast-grep/lang-python', 'diff'];
      if (language && name !== 'broken') packages.push(`@ast-grep/lang-${language}`);
      for (const pkg of packages) {
        const link = join(target, pkg);
        mkdirSync(dirname(link), { recursive: true });
        symlinkSync(resolve(modules, pkg), link, process.platform === 'win32' ? 'junction' : 'dir');
      }
      if (name === 'broken') {
        const invalid = join(target, '@ast-grep/lang-rust');
        mkdirSync(invalid);
        writeFileSync(join(invalid, 'index.js'), `module.exports = {
          libraryPath: ${JSON.stringify(join(invalid, 'missing.so'))}, languageSymbol: 'tree_sitter_rust'
        }`);
      }
    }
    const child = Bun.spawnSync([process.execPath, script, 'exercise'], {
      env: {
        ...process.env,
        AST_TEST_ROOT: root, BUN_BE_BUN: '',
        OMP_PM_MODULES: '', OMP_PM_CLI: '', OMP_PM_BUN: '', OMP_PM_LANGUAGES: '',
        PI_OMP_PM_MODULES: join(root, 'base', 'node_modules'), PI_OMP_PM_CLI: script, PI_OMP_PM_BUN: process.execPath,
      },
      stdout: 'inherit', stderr: 'inherit',
    });
    assert.equal(child.exitCode, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function exercise(root) {
  process.env.PI_OMP_PM_LANGUAGES = JSON.stringify([
    { name: 'python', extensions: ['py'], js: false, packages: ['@ast-grep/lang-python'] },
    { name: 'go', extensions: ['golang'], js: false, packages: ['@ast-grep/lang-go'] },
    { name: 'rust', extensions: ['rs'], js: false, packages: ['@ast-grep/lang-rust'] },
  ]);
  assert.deepEqual(languages(), ['python', 'go', 'rust']);
  assert.equal(detect('sample.golang'), 'go');
  assert.equal(detect('sample.go'), undefined);
  const python = parse('print(nested(1))', 'py').find('print($ARG)');
  assert.throws(() => parse('package p', 'go'), { code: 'LANGUAGE_NOT_INSTALLED' });
  await assert.rejects(ensure('unknown'), { code: 'UNKNOWN_LANGUAGE' });
  assert.deepEqual(await Promise.all([ensure('go'), ensure('go')]), ['go', 'go']);
  const go = parse('package p\nfunc f() { println(1) }\n', 'go');
  const before = go.find('println($ARG)');
  assert.equal(before.getMatch('ARG').text(), '1');

  process.env.AST_TEST_RUST_MODE = 'disabled';
  await assert.rejects(ensure('rust'), { code: 'AST_INSTALL_DISABLED' });
  process.env.AST_TEST_RUST_MODE = 'broken';
  await assert.rejects(ensure('rust'), { code: 'LANGUAGE_UNAVAILABLE' });
  assert.equal(before.getMatch('ARG').text(), '1');
  assert.equal(python.getMatch('ARG').text(), 'nested(1)');

  process.env.AST_TEST_RUST_MODE = 'rust';
  assert.equal(await ensure('rs'), 'rust');
  const rust = parse('fn f() { call("😀中文"); }\n', 'rust');
  const rewritten = rust.rewrite('call($ARG)', 'emit($ARG)');
  assert.equal(rewritten.text, 'fn f() { emit("😀中文"); }\n');
  assert.equal(parse(rewritten.text, 'rust').find('emit($ARG)').getMatch('ARG').text(), '"😀中文"');
  assert.equal(go.rewrite('println($ARG)', 'print($ARG)').text, 'package p\nfunc f() { print(1) }\n');
  assert.equal(before.getMatch('ARG').text(), '1');
  assert.equal(python.getMatch('ARG').text(), 'nested(1)');
  assert.equal(await ensure('go'), 'go');
  assert.equal(await ensure('rust'), 'rust');
  assert.equal(readFileSync(join(root, 'requests'), 'utf8'), 'go\nrust\nrust\nrust\n');
  assert.equal(process.env.BUN_BE_BUN, '');
  console.log('JS AST: Go then Rust loaded in one kernel; failed Rust preserved Go and Python nodes; repeat made no PM calls');
}

if (import.meta.main) {
  const root = process.env.AST_TEST_ROOT;
  if (process.argv[2] === 'exercise') {
    await exercise(root);
  } else {
    const [scope, action, language] = process.argv.slice(2);
    assert.equal(scope, 'ast');
    assert.equal(action, 'install');
    assert.equal(process.env.BUN_BE_BUN, '1');
    appendFileSync(join(root, 'requests'), `${language}\n`);
    const generation = language === 'rust' ? process.env.AST_TEST_RUST_MODE : language;
    if (generation === 'disabled') {
      console.error('Automatic installation is disabled');
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify({ modules: join(root, generation, 'node_modules') }));
    }
  }
}