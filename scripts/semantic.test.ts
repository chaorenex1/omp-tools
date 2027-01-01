import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filterMatches } from '../src/semantic';

const script = fileURLToPath(import.meta.url);
const contents = ['const foo = 1;', '"😀é"; foo;', 'const foo = 2;', '"😀é"; foo;', 'foo;', 'foo;', 'foo;', 'foo;', 'foo;'].join('\r\n');

async function serve() {
  let input = Buffer.alloc(0);
  let text: string | undefined;
  for await (const chunk of process.stdin) {
    input = Buffer.concat([input, chunk]);
    for (let header = input.indexOf('\r\n\r\n'); header >= 0; header = input.indexOf('\r\n\r\n')) {
      const size = Number(/Content-Length: (\d+)/i.exec(input.toString('ascii', 0, header))?.[1]);
      const end = header + 4 + size;
      if (end > input.length) break;
      const request = JSON.parse(input.toString('utf8', header + 4, end));
      input = input.subarray(end);
      let result: unknown = null;
      switch (request.method) {
        case 'initialize':
          result = { capabilities: { definitionProvider: true, hoverProvider: true, positionEncoding: 'utf-8' } };
          break;
        case 'textDocument/didOpen': text = request.params.textDocument.text; break;
        case 'textDocument/didChange': text = request.params.contentChanges[0].text; break;
        case 'textDocument/hover':
        case 'textDocument/definition': {
          const { textDocument: { uri }, position: { line, character } } = request.params;
          assert.equal(text, contents);
          assert.equal(character, line === 1 || line === 3 ? 10 : 0);
          const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } };
          const link = { targetUri: uri, targetSelectionRange: range, targetRange: {
            start: { line: 0, character: 0 }, end: { line: 0, character: 13 },
          } };
          const other = { uri, range: { start: { line: 2, character: 6 }, end: { line: 2, character: 9 } } };
          if (line === 8) {
            result = request.method === 'textDocument/hover' ? { contents: ['foo: string', 'foo: number'] } :
              [link, { uri, range: { start: { line: 0, character: 2 }, end: range.end } }];
          } else if (request.method === 'textDocument/hover') {
            result = { contents: { kind: 'markdown', value: line === 7 ? 'The fallback type is string.' :
              `\`\`\`typescript\nconst foo: ${line === 1 ? 'string | number' : 'string'}\n\`\`\`\n\nDocumentation mentions number.` } };
          } else if (line === 1) result = [link, link];
          else if (line === 3) result = other;
          else if (line === 4) result = [link, other];
          else if (line === 6) result = { uri, range: { start: { line: -1, character: 6 }, end: range.end } };
          break;
        }
        case 'exit': return;
      }
      if (request.id !== undefined) {
        const payload = JSON.stringify({ jsonrpc: '2.0', id: request.id, result });
        process.stdout.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
      }
    }
  }
}

async function exercise(root: string) {
  const cwd = join(root, 'test # workspace');
  await mkdir(cwd);
  const path = 'test.sem';
  await writeFile(join(cwd, path), contents);
  await writeFile(join(cwd, 'lsp.json'), JSON.stringify({ servers: { fixture: {
    command: process.execPath, args: [script, '--semantic-server'], fileTypes: ['.sem'], rootMarkers: ['lsp.json'],
  } } }));
  const lines = [...contents.matchAll(/(?:"😀é"; )?foo;/gu)];
  const sha256 = createHash('sha256').update(contents).digest('hex');
  const matches = lines.map(line => {
    const start = Buffer.byteLength(contents.slice(0, line.index + line[0].indexOf('foo')));
    return { path, start, end: start + 3, sha256, captures: { NAME: { start, end: start + 3, text: 'foo' } } };
  });
  const { Settings, withActiveSettings } = await import('@oh-my-pi/pi-coding-agent/config/settings');
  const { shutdownAll } = await import('@oh-my-pi/pi-coding-agent/lsp/client');
  const scope = Settings.isolated();
  const definition = { capture: 'NAME', definition: { path: './test.sem', line: 1, column: 7 } };
  const typed = { capture: 'NAME', type: 'string' };
  try {
    await withActiveSettings(scope, async () => {
      assert.deepEqual(await filterMatches(cwd, matches.slice(0, 2), definition), [0]);
      assert.deepEqual(await filterMatches(cwd, matches.slice(0, 2), { ...definition, definition: { ...definition.definition, column: 1 } }), []);
      assert.deepEqual(await filterMatches(cwd, matches.slice(0, 2), typed), [1]);
      assert.deepEqual(await filterMatches(cwd, matches.slice(0, 2), { ...definition, ...typed }), []);
      await assert.rejects(filterMatches(cwd, [matches[2]], definition), /ambiguous definitions/);
      await assert.rejects(filterMatches(cwd, [matches[3]], definition), /no definition/);
      await assert.rejects(filterMatches(cwd, [matches[4]], definition), /invalid or non-file LSP definition/);
      await assert.rejects(filterMatches(cwd, [matches[5]], typed), /unambiguous identifier type/);
      await assert.rejects(filterMatches(cwd, [matches[6]], typed), /unambiguous identifier type/);
      await assert.rejects(filterMatches(cwd, [matches[6]], { capture: 'NAME', definition: { path, line: 1 } }), /ambiguous definitions/);
      await assert.rejects(filterMatches(cwd, [{ ...matches[0], sha256: '0'.repeat(64) }], definition), /changed since the AST match/);
      const cancelled = AbortSignal.abort(new Error('stop before semantic verification'));
      await assert.rejects(filterMatches(cwd, [matches[0]], definition, cancelled), /stop before semantic verification/);
      assert.equal(await readFile(join(cwd, path), 'utf8'), contents);
    });
    await withActiveSettings(Settings.isolated({ 'lsp.projectConfig': false }), async () => {
      await assert.rejects(filterMatches(cwd, [matches[0]], definition), /No language server/);
    });
    await withActiveSettings(Settings.isolated({ 'lsp.enabled': false }), async () => {
      await assert.rejects(filterMatches(cwd, [matches[0]], definition), /LSP is disabled/);
    });
  } finally {
    await shutdownAll();
  }
}

if (Bun.argv[2] === '--semantic-server') await serve();
else if (Bun.argv[2] === '--semantic-exercise') await exercise(Bun.argv[3]);
else {
  const { test } = await import('bun:test');
  test('semantic guards verify encoded identifiers through the SDK and fail closed on unknown answers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pm semantic '));
    try {
      const proc = Bun.spawn([process.execPath, script, '--semantic-exercise', root], {
        cwd: root,
        env: { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
          XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
          PI_CODING_AGENT_DIR: join(root, 'agent'), OMP_UNTRUSTED_PROJECT: '0' },
        stdout: 'ignore', stderr: 'pipe', signal: AbortSignal.timeout(8000),
      });
      const [exit, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      assert.equal(exit, 0, stderr);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);
}
