import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, parseFile, detect, languages, diff } from '../runtime/omp-ast/index.js';
import { testDynamicLanguages } from './ast-js-test.dynamic.js';

const python = '# print("ignored")\r\nlabel = "😀中文"; print(\r\n    nested(label), # inline\r\n)\r\ntext = "print(0)"\r\n';
const py = parse(python, 'py');
const pattern = 'print($ARG)';
const match = py.find(pattern);
assert.equal(py.root().kind(), 'module');
assert.equal(py.findAll(pattern).length, 1);
assert.equal(match.getMatch('ARG').text(), 'nested(label)');
assert.equal(match.getMatch('ARG').children()[0].text(), 'nested');
assert.deepEqual(py.range(match).start, { byte: 42, line: 1, column: 22 });
const preview = py.rewrite(pattern, 'emit($ARG)');
assert.equal(preview.count, 1);
assert.equal(preview.text, python.replace('print(\r\n    nested(label), # inline\r\n)', 'emit(nested(label))'));
assert.match(preview.diff, /\+label = "😀中文"; emit\(nested\(label\)\)\r?\n/);
assert.equal(parse(preview.text, 'python').find('emit($ARG)').getMatch('ARG').text(), 'nested(label)');
assert.equal(py.rewrite(pattern, 'emit($ARG)').text, preview.text);
assert.deepEqual(py.rewrite('missing($ARG)', 'emit($ARG)'), { text: python, diff: '', count: 0, edits: [] });

const ts = 'const literal = "fetch(url, options)"; // fetch(url, options)\nfetch(\n  buildUrl("中文😀"), { signal: controller.signal }\n);';
const typescript = parse(ts, 'ts');
assert.equal(typescript.findAll('fetch($URL, $OPTS)').length, 1);
const request = typescript.find('fetch($URL, $OPTS)');
assert.equal(request.getMatch('URL').text(), 'buildUrl("中文😀")');
assert.equal(request.getMatch('OPTS').find({ rule: { kind: 'member_expression' } }).text(), 'controller.signal');
const args = typescript.rewrite('fetch($$$ARGS)', 'client.request($$$ARGS)');
assert.equal(args.text, ts.replace('\nfetch(\n  ', '\nclient.request(').replace(' }\n);', ' });'));
assert.equal(parse(args.text, 'ts').find('client.request($URL, $OPTS)').getMatch('OPTS').kind(), 'object');
assert.equal(typescript.hasErrors(), false);
assert.equal(parse('let = ', 'typescript').hasErrors(), true);
assert.throws(() => parse('let = ', 'typescript').rewrite('fetch($$$ARGS)', 'emit($$$ARGS)'), SyntaxError);
assert.throws(() => typescript.rewrite('fetch($$$ARGS)', 'client.[($$$ARGS)'), SyntaxError);
const separated = 'f("😀中文");\r\n// untouched\r\nf("é");\r\n';
const pair = parse(separated, 'js');
const multiple = pair.rewrite('f($ARG)', 'g($ARG)');
assert.equal(multiple.text, 'g("😀中文");\r\n// untouched\r\ng("é");\r\n');
assert.equal(multiple.count, 2);
assert.deepEqual(multiple.edits, [
  { start: 0, end: 15, replacement: 'g("😀中文")' },
  { start: 32, end: 39, replacement: 'g("é")' },
]);
assert.deepEqual(pair.rewrite('f($ARG)', 'f($ARG)'), { text: separated, diff: '', count: 0, edits: [] });
assert.equal(parse('if (x { foo(1); }', 'typescript').hasErrors(), true);
assert.equal(parse('let x: number = 1', 'typescript').root().kind(), 'program');
assert.equal(parse('let x = <X />', 'tsx').hasErrors(), false);
assert.equal(parse('let x = <X />', 'jsx').hasErrors(), false);
assert.equal(parse('let x = 1', 'js').hasErrors(), false);
assert.equal(detect('test.PY'), 'python');
assert.equal(detect('test.unknown'), undefined);
assert.ok(['python', 'typescript', 'tsx', 'javascript', 'jsx'].every(lang => languages().includes(lang)));
assert.equal(diff('same', 'same'), '');
assert.match(diff('a', 'b', 'actual.txt'), /^--- .*actual\.txt/m);

const root = mkdtempSync(join(tmpdir(), 'omp-ast-js-test-'));
try {
  const path = join(root, 'sample.unknown');
  writeFileSync(path, python);
  assert.throws(() => parseFile(path), { code: 'UNKNOWN_LANGUAGE' });
  const file = parseFile(path, 'python');
  assert.equal(file.file, path);
  assert.equal(file.rewrite(pattern, 'emit($ARG)').count, 1);
  assert.equal(readFileSync(path, 'utf8'), python);
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('JS AST: Python and TS searches, native captures, UTF-8 ranges, and rewrite previews passed');
if (process.argv.includes('--dynamic')) {
  testDynamicLanguages(process.env.OMP_PM_MODULES || process.env.PI_OMP_PM_MODULES);
}