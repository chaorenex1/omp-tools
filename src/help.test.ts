import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkEvalPackages } from './eval-packages';
import { pmHelp } from './help';

test('the index links to resolvable topic pages regardless of case', () => {
  const index = pmHelp([]);
  if (index.topic !== 'index') throw new Error('Expected the help index');
  for (const { name } of index.topics) expect(pmHelp([name.toUpperCase()]).topic).toBe(name);
});

test('topic errors distinguish typos from extra or unrelated arguments', () => {
  expect(() => pmHelp(['reafctor'])).toThrow('Did you mean refactor?');
  expect(() => pmHelp(['langg'])).toThrow('Did you mean lang?');
  expect(() => pmHelp(['constructor'])).toThrow('Run pm help to list topics.');
  expect(() => pmHelp(['py', '--dry-run'])).toThrow('Usage: pm help [TOPIC]');
});

const runtime = join(import.meta.dir, '..', 'runtime');
const astTest = test.skipIf(!process.env.OMP_PM_MODULES && !process.env.PI_OMP_PM_MODULES);
for (const language of ['js', 'py'] as const) {
  astTest(`${language} help example previews without writing and then applies only filtered matches`, async () => {
    const page = pmHelp(['ast']);
    if (page.topic !== 'ast') throw new Error('Expected the AST help page');
    const { preview, apply } = page.examples[language];
    const cwd = await mkdtemp(join(tmpdir(), 'omp-help-'));
    const target = 'src/client.ts';
    const outside = 'outside.ts';
    const source = 'request(1);\nlegacyRequest(2);\nif (flag) { request(3); }\n';
    const other = 'request(4);\n';
    try {
      await mkdir(join(cwd, 'src'));
      await Promise.all([writeFile(join(cwd, target), source), writeFile(join(cwd, outside), other)]);
      const env: NodeJS.ProcessEnv = { ...process.env, OMP_PM_BUN: process.execPath, BUN_BE_BUN: '1',
        PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: runtime };
      delete env.PI_OMP_PM_AST_RECEIPTS;
      let argv: string[];
      if (language === 'js') {
        await linkEvalPackages(cwd, undefined, [], runtime);
        await writeFile(join(cwd, 'example.mjs'), `${preview}
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
assert.equal(readFileSync(${JSON.stringify(target)}, 'utf8'), ${JSON.stringify(source)})
${apply}`);
        argv = [process.execPath, 'example.mjs'];
      } else {
        const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
        argv = [python, '-c', `${preview}
from pathlib import Path
assert Path(${JSON.stringify(target)}).read_text(encoding='utf-8') == ${JSON.stringify(source)}
${apply}`];
      }
      const result = Bun.spawnSync(argv, { cwd, env });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(await readFile(join(cwd, target), 'utf8')).toBe('nextRequest(1);\nnextRequest(2);\nif (flag) { request(3); }\n');
      expect(await readFile(join(cwd, outside), 'utf8')).toBe(other);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}
