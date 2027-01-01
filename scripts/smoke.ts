import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createControl } from '../src/control';
import { astSmoke } from './ast-smoke';

const root = await mkdtemp(join(tmpdir(), 'omp pm '));
const control = createControl(root, console.warn);
try {
  const pm = await control.ready();
  const { platform, tools } = pm.status;
  console.log(platform, (await pm.run(['mise', '--version'], root)).stdout.trim());
  for (const name of ['uv', 'python', 'bun'] as const) {
    const result = await pm.run([name, '--version'], root);
    if (name !== 'python' || Number(tools.python!.version.split('.')[1]) >= 11) {
      assert.equal((result.stdout || result.stderr).trim(), tools[name]?.version);
    }
    console.log(name, tools[name]?.source, tools[name]?.version);
  }
  const versionArgs: Record<string, string> = {
    restic: 'version', rclone: 'version', magick: '-version', pdftotext: '-v',
    ffmpeg: '-version', ffprobe: '-version', '7za': 'i', '7zz': 'i', '7zzs': 'i',
  };
  for (const name of Object.keys(pm.status.binaries)) {
    const result = await pm.run([name, versionArgs[name] ?? '--version'], root);
    console.log(name, (result.stdout || result.stderr).trim().split('\n')[0]);
  }
  await pm.run(['python', '-c', 'import sys, psutil, PIL, numpy, deepdiff, blake3, pathspec, cpuinfo, charset_normalizer, watchfiles, rapidfuzz; assert sys.prefix != sys.base_prefix'], root);
  await pm.run(['bun', '-e', `import equal from 'fast-deep-equal/es6'; import csv from 'papaparse';
    import match from 'picomatch'; import {diffLines} from 'diff'; import {PNG} from 'pngjs'; import pixelmatch from 'pixelmatch';
    const pixel = new PNG({width:1, height:1}).data;
    if (!equal(csv.parse('a,b').data, [['a','b']]) || !match('*.ts')('x.ts') || diffLines('a','b').length !== 2 ||
      pixelmatch(pixel, pixel, null, 1, 1) !== 0) process.exit(1)`], root);
  const warm = await control.ready();
  assert.equal(warm.status.native, pm.status.native);
  assert.equal(warm.status.modules, pm.status.modules);
  assert.equal(warm.status.venv, pm.status.venv);
  assert.equal(Bun.which('mise', { PATH: warm.environment.PATH }), pm.status.mise);
  const python = (await pm.run(['python3', '-c', 'import sys; print(sys.executable)'], root)).stdout.trim();
  const venv = join(root, 'test environment');
  await pm.run(['uv', 'venv', '--python', python, venv], root);
  const interpreter = join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  await pm.run([interpreter, '-c', 'import sys; assert sys.prefix != sys.base_prefix'], root);
  await astSmoke(control, root);
} finally {
  await control.close();
  await rm(root, { recursive: true, force: true });
}
