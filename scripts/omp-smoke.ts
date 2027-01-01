import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const provider = 'omp-smoke-vllm';
const model = 'scripted-tool-calls';
const success = 'OMP_SMOKE_COMPLETE';
const mode = process.argv[2];
const driverOnly = mode === '--driver-only';
const postEdit = mode === '--post-edit';
const discovery = mode === '--discovery';
assert.deepEqual(process.argv.slice(2), driverOnly || postEdit || discovery ? [mode] : []);

type Args = Record<string, unknown>;
type Step = {
  label: string;
  tool: 'bash' | 'eval' | 'pm' | 'ast_edit' | 'resolve';
  args: Args | (() => Args);
  check: (text: string) => void | Promise<void>;
};
type Chat = {
  model: string;
  stream: boolean;
  tools: { function: { name: string } }[];
  messages: { role: string; content: string | { type: string; text?: string }[]; tool_call_id?: string }[];
};

type Status = {
  active: { venv: string; modules: string; groups: string[] };
  selection: { groups: string[] };
  installed: Record<string, { path: string; version: string; source: string }>;
};

function checkMarker(text: string, marker: string) {
  assert.ok(text.split(/\r?\n/).some(line => line.trim() === marker), `${marker} not found in tool result:\n${text}`);
}

function evalStep(language: 'js' | 'py', label: string, source: string | (() => string)): Step {
  const marker = `SMOKE_${label}`;
  const print = language === 'js' ? 'console.log' : 'print';
  return {
    label, tool: 'eval',
    args: () => ({ language, title: label, timeout: 240,
      code: `${typeof source === 'function' ? source() : source}\n${print}(${JSON.stringify(marker)})` }),
    check: text => checkMarker(text, marker),
  };
}

function fixture(kind: string, prefix: string, call: string, suffix: string, pattern: string, template: string,
  replacement: string, newPattern: string, captures: Record<string, string>, invalid: string) {
  return {
    kind, source: prefix + call + suffix, call, pattern, template, replacement, newPattern, captures, invalid,
    expected: prefix + replacement + suffix,
    start: Buffer.byteLength(prefix), end: Buffer.byteLength(prefix + call),
  };
}

const fixtures = {
  py: fixture('call', 'note = "汉😀 print(fake())"; value = ', 'print(\r\n    wrap("雪😀", ["冰"])\r\n)',
    '\r\n# print(fake())\r\n', 'print($X)', 'log($X)', 'log(wrap("雪😀", ["冰"]))', 'log($X)',
    { X: 'wrap("雪😀", ["冰"])' }, 'def broken(:\r\n'),
  ts: fixture('call_expression', 'const note = "汉😀 fetch(fake(), fake())"; const value = ',
    'fetch(\r\n  makeUrl("雪😀"),\r\n  { headers: wrap({ label: "冰" }) }\r\n)',
    ';\r\n// fetch(fake(), fake())\r\n', 'fetch($URL, $OPTS)', 'request($URL, $OPTS)',
    'request(makeUrl("雪😀"), { headers: wrap({ label: "冰" }) })', 'request($URL, $OPTS)',
    { URL: 'makeUrl("雪😀")', OPTS: '{ headers: wrap({ label: "冰" }) }' }, 'const broken = )'),
};

const rust = 'fn main() { twice(4); }';
const go = 'package main\nfunc main() { twice(7) }\n';
const pattern = 'twice($X)';
const pythonJson = (value: unknown) => `json.loads(${JSON.stringify(JSON.stringify(value))})`;

function installedState(status: Status): unknown[] {
  assert.ok(!status.selection.groups.includes('quality'), 'ensure must not enable the whole quality group');
  const { active, installed: { lizard } } = status;
  assert.ok(!active.groups.includes('quality'), 'quality must remain disabled in the active environment');
  assert.equal(lizard.source, 'uv');
  assert.ok(lizard.version && isAbsolute(lizard.path), 'lizard must have a resolved version and executable');
  return [active.venv, active.modules, lizard.path, lizard.version, lizard.source];
}

function discoverySteps(cwd: string): Step[] {
  return [
    { label: 'Agent discovers tasks and languages', tool: 'pm', args: { action: 'capabilities' }, check(text) {
      const catalog = JSON.parse(text);
      for (const [key, expected] of Object.entries({ groups: ['compare', 'quality'], languages: ['typescript', 'python'] })) {
        const names = catalog[key].map((entry: { name: string }) => entry.name);
        for (const name of expected) assert.ok(names.includes(name), `Missing ${name} in ${key}: ${names}`);
      }
    } },
    { label: 'Agent discovers guarded preview and apply', tool: 'pm', args: { action: 'help', args: ['refactor'] }, check(text) {
      const { topic, preview, apply } = JSON.parse(text);
      assert.equal(topic, 'refactor');
      assert.equal(preview.action, 'refactor');
      assert.ok(preview.paths.length && preview.rule.pattern && preview.rule.replacement && preview.guard.capture);
      assert.equal(apply.action, 'refactor');
      assert.equal(apply.args[0], 'apply');
      assert.match(apply.args[1], /token/i);
    } },
    { label: 'Bash discovers comparison tools and help topics', tool: 'bash', args: {
      command: 'pm capabilities compare > compare.json && pm help > help.json && echo SMOKE_BASH_DISCOVERY' }, async check(text) {
      checkMarker(text, 'SMOKE_BASH_DISCOVERY');
      const comparison = await Bun.file(join(cwd, 'compare.json')).json();
      assert.equal(comparison.topic, 'compare');
      assert.match(JSON.stringify(comparison.tools), /difft/);
      const help = await Bun.file(join(cwd, 'help.json')).json();
      assert.equal(help.topic, 'index');
      assert.ok(help.topics.some((item: { name: string }) => item.name === 'refactor'));
    } },
    evalStep('js', 'JS_DISCOVERY', `
import assert from 'node:assert/strict';
import { pm } from 'omp-pm';
const ts = await pm('capabilities', 'ts');
assert.equal(ts.topic, 'typescript');
assert.match(JSON.stringify(ts.capabilities), /ts-morph/);
assert.match((await pm('help', 'ast')).examples.js.preview, /omp-ast/);`),
    evalStep('py', 'PY_DISCOVERY', `
from omp_pm import pm
py = pm('capabilities', 'py')
assert py['topic'] == 'python'
assert 'libcst' in str(py['capabilities']).lower()
assert 'from omp_rules import search, preview_matches' in pm('help', 'ast')['examples']['py']['preview']`),
    { label: 'PM status with schema-filled fields stays offline', tool: 'pm', args: {
      action: 'status', args: [], packages: [], groups: [], argv: [], paths: [],
      rule: { language: '', replacement: '' }, guard: { capture: 'x', type: 'x', definition: { path: 'x', line: 1, column: 1 } },
    }, check(text) {
      assert.match(text, /not-installed/);
      assert.match(text, /pm sync/);
    } },
    { label: 'PM lists packages by state and group', tool: 'pm', args: {
      action: 'list', args: ['quality'], packages: null, groups: null, argv: [], paths: [], rule: null, guard: null,
    }, check(text) {
      assert.match(text, /disabled/);
      assert.match(text, /quality: .*lizard/);
      assert.doesNotMatch(text, /ffmpeg/i);
    } },
    { label: 'PM rejects conflicting commands', tool: 'pm', args: { action: 'status', argv: ['bun', '--version'] },
      check(text) { assert.match(text, /Use argv or action/); } },
    evalStep('js', 'PM_DETAILS', `
const cold = await tool.pm({ action: 'status' });
assert.equal(cold.details.state, 'not-installed');
assert.deepEqual(cold.details.installed, {});
assert.equal(cold.details.failure, undefined);
const inventory = await tool.pm({ action: 'list' });
assert.ok(inventory.details.some(item => item.name === 'lizard'));
assert.ok(inventory.text.includes('lizard') && inventory.text.includes('difftastic'));
assert.deepEqual(await pm('list'), JSON.parse(JSON.stringify(inventory.details)));`),
  ];
}

function acceptanceSteps(cwd: string): Step[] {
  let bashState: unknown[];
  return [
    { label: 'PM before ensure', tool: 'pm', args: {}, check(text) {
      assert.match(text, /available/);
      assert.match(text, /Python/);
      assert.doesNotMatch(text, /node_modules/);
    } },
    evalStep('js', 'PM_INITIAL_SELECTION', `
const initial = (await tool.pm({action: 'status'})).details;
if (initial.selection.groups.includes('quality') || initial.installed.lizard) throw Error('start without quality or lizard');`),
    { label: 'Bash ensures lizard', tool: 'bash', args: { timeout: 240,
      command: 'pm lang info ts > language.json && pm ensure lizard > ensure.json && pm status > status.json && echo SMOKE_BASH_PM' }, async check(text) {
      assert.equal((await Bun.file(join(cwd, 'language.json')).json()).formatter, 'biome');
      checkMarker(text, 'SMOKE_BASH_PM');
      const ensured = installedState(await Bun.file(join(cwd, 'ensure.json')).json());
      bashState = installedState(await Bun.file(join(cwd, 'status.json')).json());
      assert.deepEqual(ensured, bashState);
    } },
    evalStep('js', 'JS_PM_AND_AST', () => `
import assert from 'node:assert/strict';
import { pm } from 'omp-pm';
import { parse, ensure } from 'omp-ast';
const smokeStatus = await pm('status');
if (smokeStatus.installed['ts-morph']) {
  const {Project} = await import('ts-morph');
  const project = new Project({useInMemoryFileSystem:true});
  const file = project.createSourceFile('example.ts', 'const before = 1; console.log(before);');
  file.getVariableDeclarationOrThrow('before').rename('after');
  assert.equal(file.getFullText(), 'const after = 1; console.log(after);');
}
const smokeLang = await pm('lang', 'ensure', 'ts', 'lsp', '--dry-run');
assert.deepEqual(smokeLang.packages.sort(), ['node','typescript','typescript-language-server']);
const smokeState = s => [s.active.venv, s.active.modules, s.installed.lizard.path, s.installed.lizard.version, s.installed.lizard.source];
assert.ok(!smokeStatus.selection.groups.includes('quality'));
assert.deepEqual(smokeState(smokeStatus), ${JSON.stringify(bashState)});
const observed = (await tool.pm({action: 'status'})).details;
assert.ok(!observed.selection.groups.includes('quality') && !observed.active.groups.includes('quality'));
assert.deepEqual(smokeState(observed), smokeState(smokeStatus));
const smokeFixtures = ${JSON.stringify(fixtures)};
function smokeCheck(language, f) {
  const tree = parse(f.source, language);
  assert.ok(!tree.hasErrors());
  const matches = tree.findAll(f.pattern);
  assert.equal(matches.length, 1);
  const [node] = matches;
  assert.equal(node.kind(), f.kind);
  assert.equal(node.text(), f.call);
  assert.ok(node.children().length > 1);
  for (const [name, text] of Object.entries(f.captures)) assert.equal(node.getMatch(name).text(), text);
  const { start, end } = tree.range(node);
  assert.deepEqual([start.byte, end.byte], [f.start, f.end]);
  const edited = tree.rewrite(f.pattern, f.template);
  assert.equal(edited.count, 1);
  assert.equal(edited.text, f.expected);
  assert.ok(edited.diff.includes(f.replacement));
  assert.deepEqual(tree.rewrite(f.pattern, f.template), edited);
  const reparsed = parse(edited.text, language);
  assert.ok(!reparsed.hasErrors());
  assert.equal(reparsed.find(f.newPattern).text(), f.replacement);
  assert.equal(reparsed.findAll('missing($X)').length, 0);
  assert.ok(parse(f.invalid, language).hasErrors());
  return node;
}
smokeCheck('py', smokeFixtures.py);
const smokeOldBase = smokeCheck('ts', smokeFixtures.ts);`),
    evalStep('py', 'PY_PM_AND_AST', () => `
import json
import omp_ast as smoke_ast
from omp_pm import pm
smoke_status = pm('status')
if 'libcst' in smoke_status['installed']:
    import libcst as cst
    source = 'before = 1  # stay'
    tree = cst.parse_module(source)
    assert tree.deep_replace(tree.body[0].body[0].targets[0].target, cst.Name('after')).code == 'after = 1  # stay'
assert pm('lang', 'ensure', 'py', 'refactor', '--dry-run')['packages'] == ['libcst']
def smoke_state(s):
    lizard = s['installed']['lizard']
    return [s['active']['venv'], s['active']['modules'], lizard['path'], lizard['version'], lizard['source']]
assert 'quality' not in smoke_status['selection']['groups']
assert smoke_state(smoke_status) == ${pythonJson(bashState)}
smoke_fixtures = ${pythonJson(fixtures)}
def smoke_check(language, f):
    tree = smoke_ast.parse(f['source'], language)
    assert not tree.has_errors()
    node, = tree.find_all(f['pattern'])
    assert node.kind() == f['kind'] and node.text() == f['call']
    assert len(node.children()) > 1
    for name, text in f['captures'].items():
        assert node.get_match(name).text() == text
    span = tree.range(node)
    assert (span.start.byte, span.end.byte) == (f['start'], f['end'])
    edited = tree.rewrite(f['pattern'], f['template'])
    assert edited.count == 1 and edited.text == f['expected'] and f['replacement'] in edited.diff
    assert tree.rewrite(f['pattern'], f['template']) == edited
    reparsed = smoke_ast.parse(edited.text, language)
    assert not reparsed.has_errors()
    assert reparsed.find(f['newPattern']).text() == f['replacement']
    assert not reparsed.find_all('missing($X)')
    assert smoke_ast.parse(f['invalid'], language).has_errors()
    return node
smoke_check('py', smoke_fixtures['py'])
smoke_old_base = smoke_check('ts', smoke_fixtures['ts'])`),
    evalStep('js', 'JS_RUST', `await ensure('rust');
const smokeRust = parse(${JSON.stringify(rust)}, 'rust');
const smokeOldRust = smokeRust.find(${JSON.stringify(pattern)});
assert.equal(smokeOldRust.getMatch('X').text(), '4');`),
    evalStep('py', 'PY_RUST', `smoke_ast.ensure('rust')
smoke_rust = smoke_ast.parse(${JSON.stringify(rust)}, 'rust')
smoke_old_rust = smoke_rust.find(${JSON.stringify(pattern)})
assert smoke_old_rust.get_match('X').text() == '4'`),
    evalStep('js', 'JS_GO_KEEP_NODES', `await ensure('go');
assert.equal(parse(${JSON.stringify(go)}, 'go').find(${JSON.stringify(pattern)}).getMatch('X').text(), '7');
const smokeReady = smokeState(await pm('status'));
await ensure('rust');
await ensure('go');
assert.deepEqual(smokeState(await pm('status')), smokeReady);
assert.equal(parse(${JSON.stringify(rust)}, 'rust').find(${JSON.stringify(pattern)}).getMatch('X').text(), '4');
assert.equal(smokeOldRust.text(), 'twice(4)');
assert.equal(smokeOldRust.getMatch('X').text(), '4');
assert.equal(smokeOldBase.getMatch('URL').text(), smokeFixtures.ts.captures.URL);`),
    evalStep('py', 'PY_GO_KEEP_NODES', `smoke_ast.ensure('go')
assert smoke_ast.parse(${JSON.stringify(go)}, 'go').find(${JSON.stringify(pattern)}).get_match('X').text() == '7'
smoke_ready = smoke_state(pm('status'))
smoke_ast.ensure('rust')
smoke_ast.ensure('go')
assert smoke_state(pm('status')) == smoke_ready
assert smoke_ast.parse(${JSON.stringify(rust)}, 'rust').find(${JSON.stringify(pattern)}).get_match('X').text() == '4'
assert smoke_old_rust.text() == 'twice(4)'
assert smoke_old_rust.get_match('X').text() == '4'
assert smoke_old_base.get_match('URL').text() == smoke_fixtures['ts']['captures']['URL']`),
    evalStep('js', 'WORKSPACE_CONFLICT', `
import { preview, apply } from 'omp-ast/workspace.js';
import { writeFileSync, readFileSync } from 'node:fs';
const smokeSource = 'print(1)\\r\\n# unrelated\\r\\nprint(2)\\r\\n';
writeFileSync('one.py', smokeSource);
writeFileSync('two.py', smokeSource);
const smokePlan = preview('.', s => parse(s, 'py').rewrite('print($X)', 'log($X)'), {include: p => p.endsWith('.py')});
assert.equal(smokePlan.count,4);
assert.equal(smokePlan.files[0].edits.length,2);
assert.equal(readFileSync('one.py', 'utf8'),smokeSource);
writeFileSync('two.py', '# user edit');
assert.equal(apply(smokePlan).ok, false);
assert.equal(readFileSync('two.py', 'utf8'), '# user edit');
assert.equal(readFileSync('one.py', 'utf8'),smokeSource);`),
  ];
}

async function postEditSteps(cwd: string): Promise<Step[]> {
  for (const tool of ['ruff', 'biome', 'typescript-language-server']) {
    assert.ok(Bun.which(tool, { PATH: process.env.PATH }), `post-edit smoke needs ${tool} on PATH`);
  }
  await writeFile(join(cwd, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
  await writeFile(join(cwd, 'sample.ts'), 'const value:number=1;\n');
  const semantic = join(cwd, 'semantic.ts');
  const calls = `export function request(s: string) { return s; }
export function nextRequest(s: string) { return s; }
export const label = '😀'; request("outer");
export function wrap(request: (s: string) => string) { return request("inner"); }
export function typed(s: string, n: number) { String(s); String(n); }
`;
  await writeFile(semantic, calls);
  const guarded = {
    action: 'refactor', paths: ['semantic.ts'], args: [], packages: [], groups: [], argv: [],
    rule: { language: 'ts', pattern: '$FN($$$ARGS)', where: { FN: { kind: 'identifier', regex: '^request$' } },
      replacement: 'nextRequest($$$ARGS)' },
    guard: { capture: 'FN', definition: { path: 'semantic.ts', line: 1 } },
  };
  let token: string;
  const file = join(cwd, 'sample.py');
  const original = 'answer=print( 1 )\n';
  await writeFile(file, original);
  await writeFile(join(cwd, 'ruff.toml'), '[lint]\nselect = ["F"]\n');
  const check = async (text: string, name = 'missing') => {
    assert.match(text, /sample\.py .*ruff: formatted.*LSP .*ruff/i);
    assert.match(text, /F821|undefined name/i);
    assert.ok(text.includes(name), `Expected a fresh diagnostic for ${name}: ${text}`);
    assert.equal(await Bun.file(file).text(), `answer = ${name}(1)\n`);
  };
  return [
    { label: 'staged native edit is read-only', tool: 'ast_edit',
      args: { paths: ['sample.py'], ops: [{ pat: 'print($X)', out: 'missing($X)' }] },
      async check(text) {
        assert.match(text, /staged|resolve/i);
        assert.doesNotMatch(text, /post-edit/);
        assert.equal(await Bun.file(file).text(), original);
      } },
    { label: 'native resolve formats and diagnoses', tool: 'resolve', args: { reason: 'Apply the staged test rewrite' }, check },
    { ...evalStep('js', 'JS_APPLY', `
import { preview, apply } from 'omp-ast/workspace.js';
import { writeFileSync } from 'node:fs';
writeFileSync('sample.py', ${JSON.stringify(original)});
const plan = preview('.', [{path:'sample.py', start:7, end:12, replacement:'missing_js'}]);
if (!plan.files[0].diff.includes('answer = missing_js(1)')) throw Error(JSON.stringify(plan));
const applied = apply(plan);
if (!applied.ok || applied.warning) throw Error(JSON.stringify(applied));`),
      async check(text) { checkMarker(text, 'SMOKE_JS_APPLY'); await check(text, 'missing_js'); } },
    { ...evalStep('py', 'PY_APPLY', `
from pathlib import Path
from omp_workspace import preview, apply
from omp_ast import parse
Path('sample.py').write_bytes(${JSON.stringify(original)}.encode())
plan = preview('.', lambda src, path: parse(src, 'py').rewrite('print($X)', 'missing_py($X)'), include=lambda p: p=='sample.py')
result = apply(plan)
assert result['ok'] and not result.get('warning'), result`),
      async check(text) { checkMarker(text, 'SMOKE_PY_APPLY'); await check(text, 'missing_py'); } },
    { ...evalStep('js', 'STALE', `if (apply(plan).ok) throw Error('stale write');`),
      check(text) { checkMarker(text, 'SMOKE_STALE'); assert.doesNotMatch(text, /post-edit/); } },
    { ...evalStep('js', 'TS_ERROR', `
const bad = preview('.', [{ path: 'sample.ts', start: 19, end: 20, replacement: '"bad"' }]);
if (!apply(bad).ok) throw Error('TS write failed');`),
      async check(text) {
        checkMarker(text, 'SMOKE_TS_ERROR');
        assert.match(text, /biome: formatted.*LSP typescript-language-server/);
        assert.match(text, /2322|not assignable/);
        assert.equal(await Bun.file(join(cwd, 'sample.ts')).text(), 'const value: number = "bad";\n');
      } },
    { ...evalStep('js', 'TS_FIXED', `
const fix = preview('.', [{ path: 'sample.ts', start: 22, end: 27, replacement: '2' }]);
if (!apply(fix).ok) throw Error('TS fix failed');`),
      check(text) {
        checkMarker(text, 'SMOKE_TS_FIXED');
        assert.match(text, /LSP typescript-language-server: OK/);
        assert.doesNotMatch(text, /2322|not assignable/);
      } },
    { label: 'guarded preview distinguishes a shadowed parameter', tool: 'pm', args: guarded, async check(text) {
      const preview = JSON.parse(text);
      assert.equal(preview.candidates, 2);
      assert.equal(preview.accepted, 1);
      assert.match(preview.files[0].diff, /nextRequest\("outer"\)/);
      assert.doesNotMatch(preview.files[0].diff, /nextRequest\("inner"\)/);
      assert.equal(await Bun.file(semantic).text(), calls);
      token = preview.token;
      assert.ok(token);
    } },
    { label: 'apply only the reviewed semantic match and report LSP', tool: 'pm',
      args: () => ({ action: 'refactor', args: ['apply', token], argv: [], paths: [], rule: null, guard: null }), async check(text) {
        const result = JSON.parse(text);
        assert.equal(result.ok, true);
        assert.match(result.diagnostics[0].diagnostics, /typescript-language-server: OK/);
        const updated = await Bun.file(semantic).text();
        assert.match(updated, /nextRequest\("outer"\)/);
        assert.match(updated, /return request\("inner"\)/);
      } },
    { label: 'a consumed preview cannot be replayed', tool: 'pm',
      args: () => ({ action: 'refactor', args: ['apply', token] }),
      check(text) { assert.match(text, /expired preview token/); } },
    { label: 'exact hover type selects only the string argument', tool: 'pm',
      args: { action: 'refactor', paths: ['semantic.ts'],
        rule: { language: 'ts', pattern: 'String($ARG)', replacement: 'nextRequest($ARG)' },
        guard: { capture: 'ARG', type: 'string' } }, async check(text) {
        const preview = JSON.parse(text);
        assert.equal(preview.candidates, 2);
        assert.equal(preview.accepted, 1);
        assert.match(preview.files[0].diff, /nextRequest\(s\)/);
        assert.doesNotMatch(preview.files[0].diff, /nextRequest\(n\)/);
        token = preview.token;
        assert.ok(token);
        await writeFile(semantic, calls + '// concurrent change\n');
      } },
    { label: 'guarded apply refuses changed source', tool: 'pm',
      args: () => ({ action: 'refactor', args: ['apply', token] }),
      async check(text) {
        assert.match(text, /source changed since the AST match/);
        assert.equal(await Bun.file(semantic).text(), calls + '// concurrent change\n');
      } },
  ];
}

function chatText(content: Chat['messages'][number]['content']) {
  return typeof content === 'string' ? content : content.flatMap(part => part.text ?? []).join('\n');
}

function checkStartup(chat: Chat) {
  const context = chat.messages.filter(message => message.role !== 'assistant' && message.role !== 'tool')
    .map(message => chatText(message.content)).join('\n');
  const summary = context.split(/\r?\n/).find(line => line.startsWith('PM ('));
  assert.ok(summary && /\bquality-\s/.test(summary) && summary.includes('- optional'),
    'the first outgoing model request must discover quality as disabled');
  console.log('PASS startup announces quality as optional and disabled');
  if (!discovery && !postEdit) return;
  const prompt = context.slice(context.indexOf(summary));
  if (postEdit) {
    assert.match(prompt, /definition\/type guards/);
    assert.doesNotMatch(prompt, /LSP disabled:/);
    console.log('PASS startup advertises semantic guards with active LSP');
  } else {
    assert.ok(chat.tools.some(tool => tool.function.name === 'pm'), 'default startup must expose the pm tool');
    for (const term of ['pm capabilities', 'pm help', 'ast_grep', 'LSP disabled', 'LibCST', 'ts-morph', 'rollback']) {
      assert.ok(prompt.includes(term), `missing ${term} in startup PM guidance:\n${prompt}`);
    }
    console.log('PASS default startup exposes pm, discovery commands, AST, disabled LSP, refactoring and rollback');
  }
}

function response(delta: Args, reason: 'tool_calls' | 'stop') {
  const frame = (payload: Args, finish_reason: string | null) => `data: ${JSON.stringify({
    id: 'omp-smoke-completion', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: payload, finish_reason }],
  })}\n\n`;
  return new Response(frame({ role: 'assistant', ...delta }, null) + frame({}, reason) + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } });
}

function loopback(steps: Step[]) {
  let sent = 0;
  let completed = false;
  let failure: Error | undefined;
  const id = (index: number) => `smoke_call_${index}`;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/chat/completions') {
      return new Response('Not found', { status: 404 });
    }
    try {
      assert.ok(!completed && !failure, 'unexpected model request after the scripted turn');
      const chat = await request.json() as Chat;
      assert.equal(chat.model, model);
      assert.equal(chat.stream, true);
      if (sent === 0 && !driverOnly) checkStartup(chat);
      if (sent > 0) {
        const previous = steps[sent - 1];
        const result = chat.messages.find(message => message.role === 'tool' && message.tool_call_id === id(sent - 1));
        assert.ok(result, `missing ${previous.label} tool result`);
        await previous.check(chatText(result.content));
        console.log(`PASS ${previous.label}`);
      }
      if (sent === steps.length) {
        completed = true;
        return response({ content: success }, 'stop');
      }
      const next = steps[sent];
      const names = chat.tools.map(tool => tool.function.name);
      let name = next.tool;
      let args = typeof next.args === 'function' ? next.args() : next.args;
      if ((name === 'ast_edit' || name === 'resolve') && !names.includes(name)) {
        args = { command: name === 'resolve' ? `resolve "${args.reason}"` : `ast_edit -j '${JSON.stringify(args)}'` };
        name = 'bash';
      }
      assert.ok(names.includes(name), `${name} is not advertised by OMP: ${names}`);
      return response({ tool_calls: [{ index: 0, id: id(sent++), type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
    } catch (error) {
      failure ??= new Error(`Loopback verification at ${steps[Math.max(0, sent - 1)]?.label}`, { cause: error });
      return response({ content: 'OMP_SMOKE_FAILED' }, 'stop');
    }
  } });
  return { server, verify(output: string) {
    if (failure) throw failure;
    assert.ok(completed && output.includes(success), `OMP did not complete the scripted turn:\n${output}`);
  } };
}

function childEnv(root: string, agent: string): NodeJS.ProcessEnv {
  const home = join(root, 'home');
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TMP: root, TEMP: root, TMPDIR: root,
    PI_CODING_AGENT_DIR: agent,
    UV_CACHE_DIR: join(agent, '..', 'uv'), BUN_INSTALL_CACHE_DIR: join(agent, '..', 'bun'),
    OMP_DAEMON_DIR: join(root, 'daemon'), OMP_DAEMON_IDLE_GRACE_MS: '100',
    NO_PROXY: '127.0.0.1', PYTHONUTF8: '1',
  };
  // Deliberately do not pass accounts, proxy settings, OMP profiles, or tool/runtime overrides.
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|LANG|LC_ALL)$/i.test(key)) env[key.toUpperCase()] = value;
  }
  return env;
}

async function run(argv: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number) {
  const child = Bun.spawn(argv, { cwd, env, stdout: 'pipe', stderr: 'pipe',
    signal: AbortSignal.timeout(timeout), stdin: 'ignore' });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  assert.equal(exit, 0, `${argv[0]} failed (exit ${exit}):\n${stdout}\n${stderr}`);
  return stdout;
}

async function linkIsolatedPlugin(omp: string, cwd: string, env: NodeJS.ProcessEnv) {
  // PI_CODING_AGENT_DIR does not move the plugin store. Ask the compiled host
  // where it will write before permitting link to replace any existing entry.
  const plugins = join(env.HOME!, '.omp', 'plugins');
  await mkdir(plugins, { recursive: true });
  const checks = JSON.parse(await run([omp, 'plugin', 'doctor', '--json'], cwd, env, 30_000));
  const store = checks.find((check: { name: string }) => check.name === 'plugins_directory');
  assert.equal(store?.message, `Found at ${plugins}`, 'Refusing to link outside the disposable OMP home');
  const repo = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  await run([omp, 'plugin', 'link', repo], cwd, env, 30_000);
  assert.equal(await realpath(join(plugins, 'node_modules', 'omp-tools')), repo);
  console.log('PASS compiled OMP linked the repository in its isolated plugin store');
}

async function removeTemp(path: string) {
  // Windows keeps the private daemon directory open briefly after the CLI exits.
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      return await rm(path, { recursive: true, force: true });
    } catch (error) {
      if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')
        || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

const omp = Bun.which('omp');
assert.ok(omp, 'Install the compiled OMP CLI and put omp on PATH');
const temp = await realpath(tmpdir());
const supplied = !mode && process.env.PM_SMOKE_DIR;
const root = supplied ? await realpath(supplied) : await mkdtemp(join(temp, 'omp-smoke-'));
const belowTemp = relative(temp, root);
assert.ok(belowTemp && belowTemp !== '..' && !belowTemp.startsWith(`..${sep}`) && !isAbsolute(belowTemp),
  'PM_SMOKE_DIR must be a dedicated directory below the system temp directory');
const agent = join(root, 'agent');
const pmRoot = join(root, 'pm');
let madeAgent = false;
let scratch: string | undefined;
try {
  // An existing agent directory might contain an auth file or extra provider configuration.
  await mkdir(agent);
  madeAgent = true;
  scratch = await mkdtemp(join(root, 'run-'));
  const cwd = join(scratch, 'project');
  const env = childEnv(scratch, agent);
  await Promise.all([mkdir(cwd), mkdir(env.HOME!)]);
  if (supplied) {
    assert.ok((await lstat(pmRoot)).isDirectory(), 'PM_SMOKE_DIR/pm must be a real, prewarmed PM directory');
    const wheels = join(root, 'wheels');
    if (existsSync(wheels)) {
      env.UV_NO_INDEX = '1';
      env.UV_FIND_LINKS = wheels;
    }
  } else if (discovery) {
    env.OMP_PM_AUTO_INSTALL = '0';
    env.UV_OFFLINE = '1';
    env.PIP_NO_INDEX = '1';
    await linkIsolatedPlugin(omp, cwd, env);
  } else if (postEdit) {
    assert.ok(process.env.OMP_PM_MODULES, 'Set OMP_PM_MODULES to an isolated AST binding directory');
    env.PI_OMP_PM_MODULES = process.env.OMP_PM_MODULES;
    env.NODE_PATH = process.env.OMP_PM_MODULES;
    // Don't lease a shared language server whose lifetime exceeds this disposable project.
    await writeFile(join(agent, 'config.yml'), 'lsp:\n  shared: false\n');
  } else if (!driverOnly) {
    // Load PM in the same isolated environment as the CLI, not in the developer's shell environment.
    const controlUrl = new URL('../src/control.ts', import.meta.url).href;
    await run([process.execPath, '-e', `
import { createControl } from ${JSON.stringify(controlUrl)};
const control = createControl(${JSON.stringify(pmRoot)}, console.warn);
try { await control.ready(); } finally { await control.close(); }
`], cwd, env, 900_000);
  }

  const steps = driverOnly ? [{ label: 'compiled Bash round trip', tool: 'bash',
    args: { command: 'echo SMOKE_LOOPBACK' }, check: (text: string) => checkMarker(text, 'SMOKE_LOOPBACK') } as const]
    : discovery ? discoverySteps(cwd) : postEdit ? await postEditSteps(cwd) : acceptanceSteps(cwd);
  const { server, verify } = loopback(steps);
  try {
    await writeFile(join(agent, 'models.yml'), JSON.stringify({ providers: { [provider]: {
      // Pin the endpoint type; only the scripted chat POST should reach this listener.
      type: 'vllm', api: 'openai-completions', baseUrl: `${server.url.origin}/v1`, auth: 'none',
      models: [{ id: model, name: model, reasoning: false, supportsTools: true, contextWindow: 131072, maxTokens: 4096 }],
    } } }));
    const extension = fileURLToPath(new URL('../index.ts', import.meta.url));
    const output = await run([omp, '-p', '--offline', '--no-session', ...(discovery ? [] : ['--no-extensions']),
      '--no-skills', '--no-rules', '--no-context-files', ...(postEdit ? [] : ['--no-lsp']), '--no-pty', '--approval-mode', 'yolo',
      '--thinking', 'off', '--model', `${provider}/${model}`, '--max-time', '12m',
      ...(discovery ? [] : ['--tools', driverOnly ? 'bash' : postEdit ? 'pm,bash,eval,lsp,ast_edit' : 'pm,bash,eval']),
      ...(driverOnly || discovery ? [] : ['--extension', extension]), 'Run the scripted checks.'], cwd, env, 730_000);
    verify(output);
    if (discovery) {
      const platforms = await readdir(pmRoot);
      assert.equal(platforms.length, 1);
      assert.deepEqual(await readdir(join(pmRoot, platforms[0])), ['bin'], 'Only the PM launcher should exist');
      console.log('PASS no mise installation or PM generation');
    }
  } finally {
    await server.stop(true);
  }
} finally {
  if (!supplied) await removeTemp(root);
  else {
    if (madeAgent) await removeTemp(agent);
    if (scratch) await removeTemp(scratch);
  }
}
