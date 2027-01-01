import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { inside, pathList, paths, pathValue, restoreManager, withoutManagedPaths } from './activation';
import { readCatalog, selectPackages, type Selection } from './catalog';
import { ensureMise, exec, miseEnvironment, target } from './mise';
import { installPackages } from './packages';

export { restoreManager, snapshot } from './activation';

const base = ['uv', 'python', 'bun'] as const;
type Tool = typeof base[number];
type Installation = { path: string; version: string; source: 'system' | 'mise' };

export interface Manager {
  status: {
    platform: string; mise: string; manifest: string; tools: Partial<Record<Tool, Installation>>;
    binaries: Record<string, string>; python: string[]; pythonRequirements?: string[]; javascript: Record<string, string>;
    venv: string; modules: string; groups: string[];
    native?: string; nativePaths?: string[]; versions?: Record<string, string>; systemVersions?: Record<string, string>;
  };
  environment: Record<string, string>;
  run(argv: string[], cwd: string, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }>;
}

const signature = { python: /^Python 3\./i, uv: /^uv \d+\./i, bun: /^\d+\./ };
const windows = process.platform === 'win32';

export function versionArgs(command: string) {
  if (/^7z(?:a|z|zs)?$/.test(command)) return ['i'];
  if (command === 'restic' || command === 'rclone' || command === 'go' || command === 'gopls') return ['version'];
  if (command === 'magick' || command === 'ffmpeg' || command === 'ffprobe') return ['-version'];
  if (command === 'pdftotext') return ['-v'];
  return ['--version'];
}

export function versionProbe(command: string) {
  const executable = command === 'gofmt' ? 'go' : command;
  return { command: executable, args: versionArgs(executable) };
}

async function probe(names: readonly string[], dirs: readonly string[], home: string, env: NodeJS.ProcessEnv,
  acceptsPath: (path: string) => boolean, acceptsVersion = (version: string) => Boolean(version), acceptsTarget = acceptsPath) {
  const options = { env, cwd: home, windowsHide: true, timeout: 5000 };
  for (const name of names) {
    for (const dir of dirs) {
      let path = Bun.which(join(dir, name));
      if (!path || !acceptsPath(path) || (windows && /[\\/]Microsoft[\\/]WindowsApps[\\/]python3?\.exe$/i.test(path))) continue;
      try {
        if (!acceptsTarget(await realpath(path))) continue;
        if (name === 'py') {
          // Resolve the Windows launcher to an actual interpreter, not a command with hidden arguments.
          const result = await exec(path, ['-3', '-I', '-S', '-c', 'import sys; print(sys.executable)'], options);
          path = result.stdout.trim();
          if (!isAbsolute(path) || !acceptsPath(path) || !acceptsTarget(await realpath(path))) continue;
        }
        const check = versionProbe(name);
        const executable = check.command === name ? path : Bun.which(join(dirname(path), check.command));
        if (!executable || (executable !== path && (!acceptsPath(executable) || !acceptsTarget(await realpath(executable))))) continue;
        const { stdout, stderr } = await exec(executable, check.args, options);
        const version = (stdout.trim() || stderr.trim()).split(/\r?\n/, 1)[0];
        if (acceptsVersion(version)) return { path, version };
      } catch {
        // Keep searching past stale launchers and broken shims.
      }
    }
  }
}

function toolNames(tool: Tool, source: Installation['source']) {
  if (tool !== 'python') return [tool];
  if (!windows) return ['python3', 'python'];
  return source === 'system' ? ['python', 'python3', 'py'] : ['python', 'python3'];
}

async function discoverSystemTools(env: NodeJS.ProcessEnv, home: string, acceptsPath: (path: string) => boolean) {
  const dirs = paths(pathValue(env)).filter(isAbsolute);
  const tools: Partial<Record<Tool, Installation>> = {};
  await Promise.all(base.map(async name => {
    const found = await probe(toolNames(name, 'system'), dirs, home, env, acceptsPath, version => signature[name].test(version));
    if (found) tools[name] = { ...found, source: 'system' };
  }));
  return tools;
}

export async function systemTools(env: NodeJS.ProcessEnv, home: string) {
  return discoverSystemTools(env, home, () => true);
}

type PrepareOptions = {
  selection?: Selection;
  force?: boolean;
  manifest?: string;
  versions?: Record<string, string>;
  lockFrom?: { venv: string; modules: string; python?: string; javascript?: string };
  reuse?: Manager['status']; // Verified active status for the same manifest and system.
  signal?: AbortSignal;
};

type ToolDeclaration = string | { version: string;[option: string]: unknown };
type MiseVersion = { installed: boolean; active: boolean; version: string; install_path: string };

function pin(entry: ToolDeclaration, version: string): ToolDeclaration {
  return typeof entry === 'string' ? version : { ...entry, version };
}

export async function prepare(root: string, warn: (message: string) => void, system: NodeJS.ProcessEnv = process.env,
  options: PrepareOptions = {}): Promise<Manager> {
  options.signal?.throwIfAborted();
  root = resolve(root);
  const home = join(root, target.id);
  const manifest = resolve(options.manifest ?? join(import.meta.dir, '..', 'mise.toml'));
  const text = await Bun.file(manifest).text();
  const packages = selectPackages(readCatalog(text), options.selection);
  const { tools: declarations = {}, vars } = Bun.TOML.parse(text) as {
    tools?: Record<string, ToolDeclaration>; vars?: Record<string, string>;
  };
  const nodeRanges = [vars?.omp_node_range, ...Object.keys(packages.javascript).map(name => vars?.[`omp_node_range_${name}`])];
  const nodeCompatible = (version: string) => nodeRanges.every(range => !range || Bun.semver.satisfies(version.replace(/^v/, ''), range));
  const nativeRoot = join(home, 'native');
  await mkdir(nativeRoot, { recursive: true });
  const realRoot = await realpath(root);
  const systemPath = pathList(...withoutManagedPaths(pathValue(system), root));
  const isSystem = (path: string) => !inside(root, path) && !inside(realRoot, path);
  const env = { ...miseEnvironment(home, manifest, system), PATH: systemPath };
  const tools = await discoverSystemTools(env, home, isSystem);
  const binaries: Record<string, string> = Object.create(null);
  const systemVersions: Record<string, string> = Object.create(null);
  const dirs = paths(systemPath).filter(isAbsolute);
  for (const name of base) {
    if (options.versions && Object.hasOwn(options.versions, name)) delete tools[name];
    if (!tools[name] && !packages.binaries.has(name)) {
      throw new Error(`${name} is not on PATH and has no installable declaration in ${manifest}`);
    }
  }
  const declarationsToInstall = await Promise.all([...packages.binaries].map(async ([id, commands]) => {
    const version = options.versions && Object.hasOwn(options.versions, id) ? options.versions[id] : undefined;
    if (base.some(name => name === id)) {
      if (tools[id as Tool]) return;
    } else if (!version) {
      const found = await Promise.all(commands.map(command => probe([command], dirs, home, env, isSystem,
        command === 'node' ? nodeCompatible : undefined)));
      if (found.every(item => item !== undefined)) {
        for (const [i, item] of found.entries()) {
          binaries[commands[i]] = item.path;
          systemVersions[commands[i]] = item.version;
        }
        return;
      }
    }
    return [id, version ? pin(declarations[id], version) : declarations[id]] as const;
  }));
  const nativeTools: Record<string, ToolDeclaration> = Object.fromEntries(
    declarationsToInstall.filter(entry => entry !== undefined),
  );
  options.signal?.throwIfAborted();
  const managedIds = Object.keys(nativeTools);
  const previous = options.reuse;
  const reuse = !options.force && previous?.native && inside(nativeRoot, previous.native) && previous.nativePaths && previous.versions
    && managedIds.length === Object.keys(previous.versions).length
    && managedIds.every(id => Object.hasOwn(previous.versions!, id))
    && await Bun.file(join(previous.native, 'mise.toml')).exists() ? previous : undefined;
  const native = reuse?.native ?? await mkdtemp(join(nativeRoot, 'g-'));
  const config = join(native, 'mise.toml');
  if (!reuse) await writeFile(config, Bun.TOML.stringify({ tools: nativeTools }));
  const { PATH: _path, ...nativeEnv } = miseEnvironment(native, config, {});
  const privateEnv = {
    ...nativeEnv,
    MISE_CACHE_DIR: join(home, 'cache'),
    ...(options.force && !options.versions ? { MISE_PREFER_OFFLINE: '0' } : {}),
  };
  const miseEnv = { ...env, ...privateEnv };
  const bin = reuse?.mise ?? await ensureMise(home, miseEnv, warn, !options.force);
  const versions: Record<string, string> = reuse?.versions ?? Object.create(null);
  let nativeDirs = reuse?.nativePaths ?? [];
  if (reuse) {
    for (const id of managedIds) {
      if (base.some(name => name === id)) tools[id as Tool] = reuse.tools[id as Tool];
      else for (const command of packages.binaries.get(id)!) binaries[command] = reuse.binaries[command];
    }
  } else if (managedIds.length) {
    const execOptions = { cwd: native, env: miseEnv, signal: options.signal, windowsHide: true, timeout: 300_000 };
    await exec(bin, ['install'], { ...execOptions, timeout: 900_000 });
    const [{ stdout: binPaths }, { stdout: metadata }] = await Promise.all([
      exec(bin, ['env', '--paths'], execOptions),
      exec(bin, ['ls', '--current', '--installed', '--json'], execOptions),
    ]);
    nativeDirs = binPaths.split(/\r?\n/).filter(dir => isAbsolute(dir) && inside(native, dir));
    const listing = JSON.parse(metadata) as Record<string, MiseVersion[]>;
    const resolved = { ...miseEnv, PATH: pathList(...nativeDirs, ...dirs) };
    const realNative = await realpath(native);
    const local = (path: string) => inside(native, path);
    await Promise.all(managedIds.map(async id => {
      const entries = listing[id]?.filter(entry => entry.installed && entry.active) ?? [];
      if (entries.length !== 1) throw new Error(`${id}: mise did not resolve one installed version`);
      const [{ version, install_path }] = entries;
      const owned = await realpath(install_path);
      if (!inside(realNative, owned)) throw new Error(`${id}: mise resolved an installation outside ${native}`);
      const targetPath = (path: string) => inside(owned, path);
      if (base.some(name => name === id)) {
        const name = id as Tool;
        const result = await probe(toolNames(name, 'mise'), nativeDirs, native, resolved, local, text => signature[name].test(text), targetPath);
        if (!result) throw new Error(`${id}: managed executable is not runnable`);
        tools[name] = { ...result, source: 'mise' };
      } else {
        for (const command of packages.binaries.get(id)!) {
          const result = await probe([command], nativeDirs, native, resolved, local, command === 'node' ? nodeCompatible : undefined, targetPath);
          if (!result) {
            throw new Error(`${id}: managed executable ${command} is not runnable. Check vars.omp_exe_${id.split(/[:/]/).at(-1)} in ${manifest}`);
          }
          binaries[command] = result.path;
        }
      }
      versions[id] = version;
      nativeTools[id] = pin(nativeTools[id], version);
    }));
    await writeFile(config, Bun.TOML.stringify({ tools: nativeTools }));
  }
  options.signal?.throwIfAborted();
  const resolved = { ...miseEnv, PATH: pathList(...nativeDirs, ...dirs) };
  const python = tools.python!;
  const bun = tools.bun!;
  const priorRequirements = previous?.pythonRequirements ?? previous?.python;
  const packageReuse = !options.force && previous ? {
    // A venv can retain absolute references to its base interpreter after creation.
    venv: previous.tools.python?.path === python.path && previous.tools.python.version === python.version &&
      (python.source !== 'mise' || previous.native === native) &&
      packages.python.length === priorRequirements?.length &&
      packages.python.every((requirement, index) => requirement === priorRequirements[index]) ? previous.venv : undefined,
    modules: previous.tools.bun?.path === bun.path && previous.tools.bun.version === bun.version &&
      Object.keys(packages.javascript).length === Object.keys(previous.javascript).length &&
      Object.entries(packages.javascript).every(([name, version]) => previous.javascript[name] === version) ? previous.modules : undefined,
  } : undefined;
  const { venv, pythonBin, modules, binaries: packageBinaries } = await installPackages(
    home, resolved, packages, tools.uv!, python, bun, options.force, options.lockFrom, options.signal, packageReuse,
  );
  options.signal?.throwIfAborted();
  const environment = {
    ...privateEnv,
    PATH: pathList(dirname(bin), dirname(pythonBin), join(modules, '.bin'), ...nativeDirs),
    VIRTUAL_ENV: venv,
    NODE_PATH: modules,
  };
  Object.assign(binaries, packageBinaries);
  const status = {
    platform: target.id, mise: bin, manifest, tools, binaries, venv, modules, native, nativePaths: nativeDirs, versions, systemVersions,
    python: packages.python, javascript: packages.javascript, groups: packages.groups
  };
  return restoreManager(status, environment, system);
}
