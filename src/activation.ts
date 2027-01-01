import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { exec } from './mise';
import type { Manager } from './pm';

const windows = process.platform === 'win32';
const snapshots = new WeakMap<Manager, Manager['environment']>();

export function inside(root: string, path: string) {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`);
}

export function pathValue(env: NodeJS.ProcessEnv, key = 'PATH') {
  return env[key] ?? (windows ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1] : undefined) ?? '';
}

export function paths(value: string) {
  return value.split(delimiter).filter(Boolean);
}

export function pathList(...entries: string[]) {
  return [...new Set(entries)].join(delimiter);
}

export function withoutManagedPaths(value: string, root: string) {
  return paths(value).filter(path => !isAbsolute(path) || !inside(root, path));
}

export function restoreManager(status: Manager['status'], overlay: Manager['environment'], system: NodeJS.ProcessEnv): Manager {
  const home = dirname(dirname(dirname(status.mise)));
  const root = dirname(home);
  const systemPath = withoutManagedPaths(pathValue(system), root);
  const systemModules = withoutManagedPaths(pathValue(system, 'NODE_PATH'), root);
  const excludedPath = new Set(systemPath);
  const excludedModules = new Set(systemModules);
  const managed = {
    ...overlay,
    PATH: pathList(...paths(overlay.PATH).filter(path => !excludedPath.has(path))),
    NODE_PATH: pathList(...paths(overlay.NODE_PATH).filter(path => !excludedModules.has(path))),
  };
  const bun = status.tools.bun?.path;
  const environment: Manager['environment'] = {
    ...managed,
    // Windows npm shims look up Bun on PATH when their Node interpreter is unavailable.
    PATH: pathList(...paths(managed.PATH), ...systemPath, ...(windows && bun ? [dirname(bun)] : [])),
    NODE_PATH: pathList(...paths(managed.NODE_PATH), ...systemModules),
  };
  const overlayKeys = new Set(Object.keys(environment).map(key => windows ? key.toUpperCase() : key));
  const ambient = Object.fromEntries(Object.entries(system).filter(([key]) => {
    const normalized = windows ? key.toUpperCase() : key;
    return !/^_*MISE_/i.test(key) && !overlayKeys.has(normalized);
  }));
  const python = join(status.venv, windows ? 'Scripts/python.exe' : 'bin/python');
  let runtime: NodeJS.ProcessEnv | undefined;
  let mise: NodeJS.ProcessEnv | undefined;
  const manager: Manager = {
    status,
    environment,
    async run(argv, cwd, signal) {
      const [name, ...args] = argv;
      if (!name) throw new Error('Expected a command to run');
      const command = windows ? name.toLowerCase().replace(/\.(exe|cmd)$/, '') : name;
      const options = { signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024 };
      if (command === 'mise') {
        mise ??= {
          ...ambient,
          ...Object.fromEntries(Object.entries(environment).filter(([key]) => key.startsWith('MISE_'))),
          PATH: pathList(...systemPath),
        };
        return exec(status.mise, args, { ...options, cwd: status.native ?? home, env: mise });
      }
      runtime ??= { ...ambient, ...environment };
      if (command === 'pm' && environment.OMP_PM_CLI) {
        return exec(status.tools.bun!.path, [environment.OMP_PM_CLI, ...args], { ...options, cwd, env: runtime });
      }
      const file = command === 'python' || command === 'python3' ? python
        : command === 'uv' || command === 'bun' ? status.tools[command]?.path
        : Object.hasOwn(status.binaries, command) ? status.binaries[command]
        : Bun.which(name, { PATH: runtime.PATH, cwd });
      if (!file) throw new Error(`Command not found: ${name}`);
      return exec(file, args, { ...options, cwd, env: runtime });
    },
  };
  snapshots.set(manager, managed);
  return manager;
}

export function snapshot(manager: Manager): Manager['environment'] {
  return snapshots.get(manager)!;
}
