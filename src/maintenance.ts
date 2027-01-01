import { existsSync } from 'node:fs';
import { lstat, readdir, realpath, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Item } from './catalog';
import { versionProbe, type Manager } from './pm';
import { generationName, protectedDirs, type State } from './state';

export type Installed = { path: string; version: string; source: string; commands?: string[] };
const pythonProbe = `
import importlib, importlib.metadata as md, json, pathlib, sys, sysconfig
result = {}
for name, module in json.loads(sys.argv[1]):
    try:
        dist = md.distribution(name)
        if module == '-':
            executable = pathlib.Path(sysconfig.get_path('scripts')) / (name + ('.exe' if sys.platform=='win32' else ''))
            if not executable.is_file(): raise ValueError(str(executable))
            path = str(executable)
        else:
            loaded = importlib.import_module(module)
            path = loaded.__file__ or next(iter(loaded.__path__))
        result[name] = dict(path=path, version=dist.version, source='uv')
    except Exception as e:
        result[name] = str(e)
print(json.dumps(result))`;

const jsProbe = `
const result = {};
const languages = {};
for(const name of JSON.parse(process.argv.at(-1))) {
  try {
    const path = require('path').join(process.cwd(), 'node_modules', name);
    const pkg = await Bun.file(require('path').join(path, 'package.json')).json();
    const commands = typeof pkg.bin === 'string' ? {[name]:pkg.bin} : pkg.bin;
    if(commands) for(const [command, bin] of Object.entries(commands)) {
      if (!await Bun.file(require('path').join(path, bin)).exists()) throw Error('missing bin: '+bin);
      const shim = require('path').join(process.cwd(), 'node_modules', '.bin', command);
      if (!['','.exe','.cmd','.bunx'].some(ext => require('fs').existsSync(shim + ext))) throw Error('missing executable: '+command);
    }
    if (!commands || pkg.exports || pkg.main) {
      const entry = Bun.resolveSync(name, process.cwd());
      if (!commands) {
        const mod = await import(entry);
        if (name.startsWith('@ast-grep/lang-')) languages[name.slice('@ast-grep/lang-'.length)] = {...mod.default};
      }
    }
    result[name] = {path,version:pkg.version,source:'bun',commands:Object.keys(commands??{})};
  } catch(e) {result[name]=String(e)}
}
if (result['@ast-grep/napi']?.path) {
  const core = require(result['@ast-grep/napi'].path);
  core.parse('typescript', 'const n = 1;');
  if (Object.keys(languages).length) {
    core.registerDynamicLanguage(languages);
    for (const name of Object.keys(languages)) core.parse(name, '');
  }
}
console.log(JSON.stringify(result))`;

function collect(stdout: string, ids: string[], installed: Record<string, Installed>, issues: string[]) {
  const results = JSON.parse(stdout.trim().split('\n').at(-1)!);
  for (const name of ids) {
    const info = results[name];
    if (info?.path && info.version) installed[name] = info;
    else issues.push(`${name}: ${info ?? 'missing distribution'}`);
  }
}

export async function inspect(manager: Manager, items: Item[], imports: Record<string, string>, probeNative = true) {
  const { status, run } = manager;
  const home = dirname(status.venv);
  const installed: Record<string, Installed> = {};
  const issues: string[] = [];
  async function probe(label: string, check: () => Promise<void>) {
    try { await check(); } catch (error) { issues.push(`${label}: ${(error as Error).message.slice(0, 500)}`); }
  }
  const python = items.filter(i => i.kind === 'python' && status.python.includes(i.id + i.version)).map(i => i.id);
  const js = Object.keys(status.javascript);
  await Promise.all([
    probe('python', async () => {
      const modules = python.map(name => [name, imports[name] ?? name.replaceAll('-', '_')]);
      const { stdout } = await run(['python', '-I', '-c', pythonProbe, JSON.stringify(modules)], home);
      collect(stdout, python, installed, issues);
    }),
    probe('bun', async () => {
      if (!js.length) return;
      const { stdout } = await run(['bun', '--no-install', '-e', jsProbe, JSON.stringify(js)], dirname(status.modules));
      collect(stdout, js, installed, issues);
    }),
    probe('mise', async () => { if (probeNative) await run(['mise', '--version'], home); }),
    ...items.filter(i => i.kind === 'binary').map(item => probe(item.id, async () => {
      const runtime = status.tools[item.id as keyof typeof status.tools];
      const path = runtime?.path ?? status.binaries[item.commands[0]];
      if (!path || !existsSync(path)) throw new Error(`not found: ${path}`);
      let version = runtime?.version ?? status.versions?.[item.id] ?? status.systemVersions?.[item.commands[0]];
      if (probeNative || !version) {
        for (const command of item.commands) {
          const probe = versionProbe(command);
          const file = runtime?.path ?? status.binaries[probe.command];
          const { stdout, stderr } = await run([file, ...probe.args], home, AbortSignal.timeout(15_000));
          const observed = (stdout || stderr).trim().split(/\r?\n/)[0];
          if (runtime && runtime.version !== observed) throw new Error(`expected ${runtime.version}, got ${observed}`);
          version ??= observed;
        }
      }
      installed[item.id] = { path, version: version!, source: runtime?.source ?? (status.versions?.[item.id] ? 'mise' : 'system') };
    })),
  ]);
  for (const item of items) {
    if (!installed[item.id]) continue;
    for (const command of item.commands) {
      if (item.kind === 'binary' && Object.hasOwn(status.tools, item.id)) continue;
      const path = status.binaries[command];
      if (!path || !existsSync(path)) issues.push(`${item.id}: missing executable ${command}`);
    }
  }
  return { ok: !issues.length, issues, installed };
}

export async function astDiagnostics(pm: Manager, language: {name: string; python: string; js: string; packages: string[]; installed: boolean}) {
  const issues: string[] = [];
  const result = { ...language, ok: false, issues };
  const cwd = dirname(pm.status.modules);
  const probe = async (key: 'python' | 'js', argv: string[]) => {
    try { await pm.run(argv, cwd, AbortSignal.timeout(10_000)); }
    catch (error) {
      result[key] = 'broken';
      const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : String(error);
      issues.push(`${key}/${language.name}: ${stderr.slice(-500)}`);
    }
  };
  if (language.python === 'native') {
    await probe('python', ['python', '-I', '-B', '-c', 'from ast_grep_py import SgRoot; import sys; SgRoot(\"\", sys.argv[1]).root()', language.name]);
  }
  if (['native', 'dynamic'].includes(language.js)) {
    await probe('js', ['bun', '--no-install', '-e', `
      const {name, packages} = JSON.parse(process.argv.at(-1));
      const core = require('@ast-grep/napi');
      if (packages.length) core.registerDynamicLanguage({ [name]: { ...require(packages[0]) } });
      core.parse(name, '').root();`, JSON.stringify(language)]);
    if (result.js === 'broken' && result.python === 'bridge') result.python = 'broken';
  }
  result.ok = language.installed && !issues.length;
  return result;
}

export async function fingerprint(paths: string[]) {
  return Promise.all([...new Set(paths)].map(async file => {
    const s = await stat(file).catch(() => undefined);
    return s ? `${s.size}:${s.mtimeMs}` : null;
  }));
}

// Query the resolvers with the original constraints; never edit a live environment.
export async function outdated(pm: Manager, items: Item[], signal?: AbortSignal) {
  const { status } = pm;
  const cwd = dirname(status.modules);
  const python = items.filter(i => i.kind === 'python').map(i => i.id + i.version);
  const native = items.filter(i => status.versions?.[i.id] && !/^\d+\.\d+\.\d+/.test(i.version)).map(i => `${i.id}@${i.version}`);
  const queries: [string, string[]][] = [];
  if (native.length) queries.push(['mise', ['mise', 'outdated', '--json', ...native]]);
  if (python.length) queries.push(['uv', ['uv', 'pip', 'install', '--no-config', '--dry-run', '--upgrade',
    '--only-binary', ':all:', '--python', status.venv, ...python]]);
  if (Object.keys(status.javascript).length) queries.push(['bun', ['bun', 'outdated', '--no-save', '--ignore-scripts']]);
  return Object.fromEntries(await Promise.all(queries.map(async ([name, args]) => {
    const { stdout, stderr } = await pm.run(args, cwd, signal);
    return [name, (stdout + stderr).trim()];
  })));
}

export async function clean(home: string, state: State, mode: 'clean' | 'gc', dryRun: boolean) {
  if (!(await lstat(home)).isDirectory()) throw new Error('PM platform root must not be a link');
  const realHome = await realpath(home);
  const keep = await protectedDirs(home, state, dryRun);
  for (const path of [...keep]) {
    try { keep.add(await realpath(path)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const paths: string[] = [], skipped: string[] = [];
  for (const key of mode === 'clean' ? ['cache'] : ['python', 'javascript', 'native']) {
    const dir = join(home, key);
    if (!existsSync(dir)) continue;
    if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== join(realHome, key)) {
      skipped.push(dir); continue;
    }
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const owned = generationName.test(entry.name);
      if (entry.isSymbolicLink() || keep.has(path) || keep.has(join(realHome, key, entry.name)) ||
          (mode === 'gc' && (!entry.isDirectory() || !owned))) {
        skipped.push(path); continue;
      }
      if (!dryRun) {
        try { await rm(path, { recursive: true, force: true }); }
        catch (e) {
          if (!['EBUSY', 'EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code!)) throw e;
          skipped.push(path); continue;
        }
      }
      paths.push(path);
    }
  }
  return { paths, skipped, dryRun };
}
