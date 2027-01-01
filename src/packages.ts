import { copyFile, link, mkdir, mkdtemp, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { readCatalog, selectPackages } from './catalog';
import { exec, target } from './mise';

export function parsePackages(text: string, platform = target.id) {
  return selectPackages(readCatalog(text, platform));
}

async function candidate(home: string, kind: 'python' | 'javascript') {
  const root = join(home, kind);
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, 'g-'));
}

type Tool = { path: string; version: string };
const windows = process.platform === 'win32';
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function executable(dir: string, name: string, command: string) {
  const path = join(dir, windows ? `${command}.exe` : command);
  const file = Bun.which(path);
  if (!file) throw new Error(`${name}: declared executable ${command} not found in ${dir}`);
  return file;
}

export async function installPackages(home: string, env: NodeJS.ProcessEnv, packages: ReturnType<typeof parsePackages>,
  uv: Tool, python: Tool, bun: Tool, force = false, lockFrom?: { venv: string; modules: string; python?: string; javascript?: string },
  signal?: AbortSignal, reuse?: { venv?: string; modules?: string }) {
  const options = { cwd: home, env, windowsHide: true, timeout: 300_000, signal };
  const binaries: Record<string, string> = Object.create(null);

  async function syncPython() {
    const active = !force && reuse?.venv;
    const venv = active || await candidate(home, 'python');
    const pythonBin = join(venv, windows ? 'Scripts/python.exe' : 'bin/python');
    if (active) return { venv, pythonBin };
    const minor = Number(python.version.split('.')[1]);
    const interpreter = minor >= 11 ? [python.path] : ['3.13', '--managed-python'];
    const config = { ...options, env: { ...env, UV_PYTHON_INSTALL_DIR: join(home, 'interpreters') } };
    await exec(uv.path, ['venv', '--no-config', '--allow-existing', '--python', ...interpreter, venv], config);
    if (packages.python.length) {
      if (lockFrom?.python) await writeFile(join(venv, 'requirements.lock'), lockFrom.python);
      const requirements = lockFrom ? ['-r', join(lockFrom.python ? venv : lockFrom.venv, 'requirements.lock')] : packages.python;
      await exec(uv.path, ['pip', 'install', '--no-config', '--only-binary', ':all:', '--python', pythonBin, ...requirements], config);
      const frozen = await exec(uv.path, ['pip', 'freeze', '--no-config', '--python', pythonBin], config);
      await writeFile(join(venv, 'requirements.lock'), frozen.stdout);
    }
    await writeFile(join(venv, '.installed'), '');
    return { venv, pythonBin };
  }

  async function syncJavascript() {
    if (!force && reuse?.modules) return reuse.modules;
    const js = await candidate(home, 'javascript');
    const modules = join(js, 'node_modules');
    const names = Object.keys(packages.javascript);
    await writeFile(join(js, 'package.json'), JSON.stringify({ private: true, dependencies: packages.javascript }));
    if (names.length) {
      if (lockFrom?.javascript) await writeFile(join(js, 'bun.lock'), lockFrom.javascript);
      else if (lockFrom) await copyFile(join(dirname(lockFrom.modules), 'bun.lock'), join(js, 'bun.lock'));
      const install = ['install', '--ignore-scripts', '--no-progress'];
      if (lockFrom) install.push('--frozen-lockfile');
      await exec(bun.path, install, { ...options, cwd: js });
    }
    // Compiled OMP's JS worker can ignore package.json main and look for index.js.
    // Only link sibling entries; relocating a nested file would break relative imports.
    for (const name of names) {
      const dir = join(modules, name);
      const index = join(dir, 'index.js');
      const commands = packages.packageCommands.get(name);
      const hasIndex = await Bun.file(index).exists();
      if (hasIndex && !commands) continue;
      const { main, bin } = await Bun.file(join(dir, 'package.json')).json();
      for (const command of commands ?? []) {
        const entry = typeof bin === 'string' ? command === basename(name) && bin
          : Object.hasOwn(bin ?? {}, command) && bin[command];
        if (typeof entry !== 'string') throw new Error(`${name}: package does not provide declared executable ${command}`);
        const target = resolve(dir, entry);
        if (!windows) {
          // Bun's POSIX links use the package shebang. Honor Node if available, with Bun as the fallback.
          const shebang = await Bun.file(target).slice(0, 128).text();
          if (/^#![ \t]*\/usr\/bin\/env[ \t]+node[ \t]*\r?\n/.test(shebang)) {
            const shim = join(modules, '.bin', command);
            await unlink(shim);
            const script = quote(target);
            await writeFile(shim, `#!/bin/sh\nif command -v node >/dev/null 2>&1; then exec node ${script} "$@"; fi\nexec ${quote(bun.path)} ${script} "$@"\n`, { mode: 0o755 });
          }
        } else if (!await Bun.file(target).exists()) {
          throw new Error(`${name}: executable ${command} targets a missing file: ${entry}`);
        }
      }
      if (hasIndex) continue;
      if (packages.bundle.includes(name)) {
        const entry = resolve(dir, main);
        if (!entry.startsWith(dir + sep)) throw new Error(`Invalid bundle entry for ${name}`);
        await exec(bun.path, ['build', entry, '--target', 'bun', '--format', 'cjs', '--outfile', index], { ...options, cwd: js });
      } else if (typeof main === 'string' && /^(?:\.\/)?[\w.-]+\.js$/.test(main)) {
        await link(join(dir, main), index);
      }
    }
    await writeFile(join(js, '.installed'), '');
    return modules;
  }

  // Do not release the shared install lock while the other package manager is still writing.
  const [pythonResult, javascriptResult] = await Promise.allSettled([syncPython(), syncJavascript()]);
  if (pythonResult.status === 'rejected') throw pythonResult.reason;
  if (javascriptResult.status === 'rejected') throw javascriptResult.reason;
  const modules = javascriptResult.value;
  const { venv, pythonBin } = pythonResult.value;
  for (const [name, commands] of packages.packageCommands) {
    const dir = Object.hasOwn(packages.javascript, name) ? join(modules, '.bin') : dirname(pythonBin);
    for (const command of commands) binaries[command] = executable(dir, name, command);
  }
  return { venv, pythonBin, modules, binaries };
}
