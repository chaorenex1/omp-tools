import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { astDiagnostics, clean, fingerprint, inspect, outdated } from './maintenance';
import { ensureMise, exec, miseEnvironment, target } from './mise';
import { resolveItem } from './catalog';
import { withoutManagedPaths } from './activation';
import { capabilities } from './capabilities';
import { pmHelp } from './help';
import { languagePlan } from './languages';
import { prepare, restoreManager, snapshot, versionArgs, type Manager } from './pm';
import { changeSelection, compatible, planned, registry, view } from './registry';
import { loadState, saveState, sessionLease, withInstallLock, type Generation, type State } from './state';

export const runtimeModules = resolve(import.meta.dir, '../runtime');
const cli = join(import.meta.dir, 'cli.ts');
const configuration = resolve(import.meta.dir, '../mise.toml');
const hash = (input: string) => new Bun.CryptoHasher('sha256').update(input).digest('hex');
const win = process.platform === 'win32';
const onDemand = ['skillshare', 'wrangler', 'gh'];
const combine = (...paths: (string | undefined)[]) => paths.filter(Boolean).join(delimiter);
const optionalText = (path: string) => readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
  if (e.code !== 'ENOENT') throw e;
  return undefined;
});
function activationResult(previous: Generation | undefined, { status }: Generation) {
  return {
    restartRequired: previous?.status.venv !== status.venv || previous.status.modules !== status.modules,
    entry: 'pm run COMMAND [ARGS...]', modules: status.modules, venv: status.venv
  };
}
function tracked(g: Generation) {
  return [g.environment.MISE_GLOBAL_CONFIG_FILE, join(g.status.venv, win ? 'Scripts/python.exe' : 'bin/python'),
  join(g.status.venv, '.installed'), join(dirname(g.status.modules), '.installed'),
  ...Object.values(g.status.binaries), ...Object.values(g.installed).map(x => x.path)];
}
async function intact(g: Generation) {
  if (!await Bun.file(g.status.mise).exists()) return false;
  const stamps = await fingerprint(tracked(g));
  return stamps.every((stamp, i) => stamp && stamp === g.stamps[i]);
}

export function createControl(root: string, warn: (message: string) => void, system: NodeJS.ProcessEnv = process.env, manifest = configuration) {
  root = resolve(root);
  const home = join(root, target.id);
  const lease = sessionLease(home, system.OMP_PM_LEASE);
  const sysPath = system.PATH ?? system.Path ?? '';
  const bin = join(home, 'bin');
  const systemPath = withoutManagedPaths(sysPath, root).join(delimiter);
  const auto = system.OMP_PM_AUTO_INSTALL !== '0';
  const fallback = auto ? join(bin, 'on-demand') : undefined;
  let launching: Promise<void> | undefined;
  let languageConfig: { hash?: string; value: string } | undefined;
  async function installLauncher(dir: string, name: string, prefix = '') {
    await mkdir(dir, { recursive: true });
    const file = join(dir, win ? `${name}.cmd` : name);
    const content = win ? `@echo off\r\nsetlocal\r\nset BUN_BE_BUN=1\r\n"%OMP_PM_BUN%" "%OMP_PM_CLI%" ${prefix}%*\r\n` :
      `#!/bin/sh\nexport BUN_BE_BUN=1\nexec "$OMP_PM_BUN" "$OMP_PM_CLI" ${prefix}"$@"\n`;
    if (await optionalText(file) !== content) await writeFile(file, content, { mode: 0o755 });
  }
  async function installLaunchers() {
    await installLauncher(bin, 'pm');
    if (fallback) await Promise.all(onDemand.map(name => installLauncher(fallback, name, `run ${name} `)));
  }
  async function launcher(g?: Generation): Promise<Record<string, string>> {
    await (launching ??= installLaunchers());
    if (!languageConfig || languageConfig.hash !== g?.manifestHash) {
      languageConfig = { hash: g?.manifestHash, value: JSON.stringify(registry(g?.manifest ?? await readFile(manifest, 'utf8')).languages) };
    }
    const vars: Record<string, string> = {
      OMP_PM_ROOT: root, OMP_PM_CLI: cli, OMP_PM_MANIFEST: manifest, OMP_PM_SYSTEM_PATH: sysPath, OMP_PM_LEASE: lease.name,
      OMP_PM_BUN: g?.status.tools.bun?.path ?? Bun.which('bun', { PATH: sysPath }) ?? process.execPath,
      OMP_PM_AUTO_INSTALL: auto ? '1' : '0',
      OMP_PM_LANGUAGES: languageConfig.value,
    };
    if (g) vars.OMP_PM_MODULES = g.status.modules;
    return {
      ...vars, ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [`PI_${k}`, v])),
      PATH: g ? combine(bin, g.environment.PATH) : combine(bin, systemPath, fallback),
      PYTHONPATH: combine(runtimeModules, system.PYTHONPATH),
      NODE_PATH: combine(runtimeModules, g?.status.modules, system.NODE_PATH)
    };
  }
  async function activate(g: Generation) {
    const extension = await launcher(g);
    extension.NODE_PATH = combine(runtimeModules, g.status.modules);
    const manager = restoreManager(g.status, { ...g.environment, ...extension }, system);
    // Fallback launchers must never shadow real executables, including system installs.
    if (fallback) manager.environment.PATH = combine(manager.environment.PATH, fallback);
    return manager;
  }
  async function current() {
    const state = await loadState(home);
    if (!state.active) return;
    if (lease.holds(state.active)) return activate(state.active);
    return withInstallLock(home, async () => {
      const { active } = await loadState(home);
      if (!active) return;
      await lease.retain(active);
      return activate(active);
    });
  }
  async function summary() {
    const data = registry(await readFile(manifest, 'utf8'));
    const overview = view(data, await loadState(home), home, manifest);
    const groups = overview.groups().map(g => `${g.name}${g.enabled ? '+' : '-'} ${g.description}`).join('; ');
    const prepare = auto ? 'pm ensure NAME; pm lang ensure LANG ROLE [--dry-run]' :
      'Automatic installs disabled; explicit pm install NAME or pm lang install LANG ROLE only';
    return [
      `PM (${overview.status().state}, ${target.id}): ${groups} (+ enabled, - optional; not proof of installation).`,
      'Check the shared tool manager before installing: pm capabilities [TASK|LANG] for tools and status, pm help [TOPIC] for examples. Both offline.',
      `Bash: pm; Eval: from omp_pm import pm / import {pm} from 'omp-pm'. ${prepare}. pm sync prepares base; pm run CMD uses the active environment.`,
    ].join('\n');
  }
  async function check(g: Generation) {
    const data = registry(g.manifest);
    const pm = restoreManager(g.status, g.environment, system);
    const report = await inspect(pm, planned(data.catalog, g.selection), data.imports);
    for (const [id, before] of Object.entries(g.installed)) {
      const current = report.installed[id];
      if (current && (current.version !== before.version || current.source !== before.source || current.path !== before.path)) {
        report.issues.push(`${id}: expected ${before.version} at ${before.path}, found ${current.version} at ${current.path}`);
      }
    }
    if (!await intact(g)) report.issues.push('Managed files or runtime versions changed');
    report.ok = !report.issues.length;
    return report;
  }
  async function reconcile(state: State, action: string, args: string[], signal?: AbortSignal) {
    const old = state.active;
    const repair = action === 'repair' || action === 'reinstall';
    if (repair && !old) throw new Error('No active generation to repair. Use pm sync');
    const text = repair ? old!.manifest : await readFile(manifest, 'utf8');
    const { catalog, imports } = registry(text);
    const defaults = compatible(catalog, old?.preferences ?? catalog.defaults);
    const temporary = action === 'ensure';
    const preferences = action === 'install' || action === 'remove' ? changeSelection(catalog, defaults, args, action === 'remove') :
      old?.preferences ? defaults : undefined;
    const selection = temporary ? changeSelection(catalog, compatible(catalog, old?.selection ?? defaults), args, false) :
      (repair || action === 'ready') && old ? compatible(catalog, old.selection) : preferences ?? defaults;
    const manifestHash = hash(text);
    const key = hash(JSON.stringify([target.id, manifestHash, selection, sysPath]));
    const force = repair || action === 'update';
    const reusable = !force && old && old.manifestHash === manifestHash &&
      old.key === hash(JSON.stringify([target.id, manifestHash, old.selection, sysPath])) && await intact(old);
    function requireRequested(status: Manager['status']) {
      if (!temporary && action !== 'install') return;
      for (const id of args) {
        if (id === '--group' || Object.hasOwn(catalog.groups, id)) continue;
        const item = resolveItem(catalog, id);
        if (item.kind === 'python' && !status.python.includes(item.id + item.version)) {
          throw new Error(`${item.id}: unavailable for this interpreter (${item.version})`);
        }
      }
    }
    if (reusable && temporary) {
      const alreadySelected = new Set(planned(catalog, old.selection));
      if (planned(catalog, selection).every(i => alreadySelected.has(i))) {
        requireRequested(old.status);
        return old;
      }
    }
    if (reusable && old.key === key) {
      if (action === 'sync') await ensureMise(home, miseEnvironment(home, manifest, system), warn);
      signal?.throwIfAborted();
      requireRequested(old.status);
      if (JSON.stringify(preferences) !== JSON.stringify(old.preferences) || state.failure) {
        const active = { ...old, preferences };
        await saveState(home, { active, previous: state.previous });
        return active;
      }
      return old;
    }
    if (!auto && (temporary || action === 'ready')) throw new Error(`Automatic installation disabled. Use pm ${args.length ? `install ${args.join(' ')}` : 'sync'}`);
    signal?.throwIfAborted();
    const items = planned(catalog, selection);
    if (repair && hash(await readFile(manifest, 'utf8')) !== manifestHash) throw new Error('Manifest changed. Restore the recorded manifest for repair or use pm update');
    const pm = await prepare(root, warn, system, {
      selection, manifest, force: force || old?.key === key, signal,
      reuse: reusable ? old.status : undefined,
      versions: repair ? old?.status.versions : undefined,
      lockFrom: repair && old ? { venv: old.status.venv, modules: old.status.modules, ...old.locks } : undefined
    });
    const { venv, modules } = pm.status;
    const locks = { python: await optionalText(join(venv, 'requirements.lock')), javascript: await optionalText(join(dirname(modules), 'bun.lock')) };
    // uv has evaluated PEP 508 markers against the actual virtual environment, not the host.
    const resolved = new Set(locks.python?.split(/\r?\n/).map(s => s.split('==')[0].toLowerCase().replace(/[-_.]+/g, '-')));
    pm.status.pythonRequirements = pm.status.python;
    pm.status.python = pm.status.python.filter(spec => !spec.includes(';') ||
      resolved.has(spec.split(/[<>=!~;\s]/)[0].toLowerCase().replace(/[-_.]+/g, '-')));
    requireRequested(pm.status);
    const report = await inspect(pm, items, imports, false);
    if (!report.ok) throw new Error(report.issues.join('; '));
    const active: Generation = {
      key, manifestHash, preferences, selection, status: pm.status, installed: report.installed,
      environment: snapshot(pm), stamps: [], manifest: text, locks
    };
    active.stamps = await fingerprint(tracked(active));
    if (active.stamps.includes(null)) throw new Error(`Candidate incomplete: ${tracked(active).filter((_, i) => active.stamps[i] === null)}`);
    if (manifestHash !== hash(await readFile(manifest, 'utf8'))) throw new Error('Manifest changed during preparation; retry pm sync');
    signal?.throwIfAborted();
    await lease.retain(active);
    await saveState(home, { active, previous: old });
    return active;
  }
  async function update(action: string, args: string[], signal?: AbortSignal) {
    return withInstallLock(home, async () => {
      const state = await loadState(home);
      try {
        if (action === 'rollback') {
          if (!state.previous) throw new Error('No previous generation');
          const report = await check(state.previous);
          if (!report.ok) throw new Error(report.issues.join('; '));
          signal?.throwIfAborted();
          await lease.retain(state.previous);
          await saveState(home, { active: state.previous, previous: state.active });
        } else {
          const active = await reconcile(state, action, args, signal);
          await lease.retain(active);
        }
        const published = await loadState(home);
        return { ...published, active: published.active! };
      } catch (error) {
        const failure = String(error).replace(/https?:\/\/[^\s]+/g, '[URL]').slice(0, 800);
        await saveState(home, { ...state, failure });
        throw error;
      }
    }, signal);
  }
  async function ready(signal?: AbortSignal): Promise<Manager> { return activate((await update('ready', [], signal)).active); }
  async function resolveOnDemand(command: string, signal?: AbortSignal) {
    const name = win ? command.toLowerCase().replace(/\.(exe|cmd)$/, '') : command;
    if (!onDemand.includes(name)) return;
    const manager = await current();
    // The activated PATH includes our own launchers.
    const installed = manager?.status.binaries[name];
    const file = (installed && Bun.which(installed)) || (systemPath && Bun.which(name, { PATH: systemPath }));
    if (file) return { file, manager };
    const prepared = await activate((await update('ensure', [name], signal)).active);
    return { file: prepared.status.binaries[name], manager: prepared };
  }
  async function execute(argv: string[], cwd: string, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const [action = 'status', ...args] = argv;
    if (action === 'help' || action === '--help') {
      const page = pmHelp(args);
      return auto ? page : { policy: 'Automatic installs disabled. Use explicit install instead of ensure for missing packages.', ...page };
    }
    if (action === 'run') {
      if (!args.length) throw new Error('Usage: pm run COMMAND [ARGS...]');
      const resolved = await resolveOnDemand(args[0], signal);
      if (resolved) {
        const { file, manager } = resolved;
        // execFile rejects Windows npm launchers; Bun handles their argument quoting.
        if (win && /\.(cmd|bat)$/i.test(file)) {
          const child = Bun.spawn([file, ...args.slice(1)], {
            env: { ...system, ...manager?.environment }, cwd, signal, windowsHide: true, stderr: 'pipe',
          });
          const [stdout, stderr, code] = await Promise.all([
            new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
          ]);
          if (code) throw new Error(`${args[0]} exited with ${code}: ${stderr || stdout}`);
          return { stdout, stderr };
        }
        return manager ? manager.run([file, ...args.slice(1)], cwd, signal) :
          exec(file, args.slice(1), { cwd, env: system, signal, windowsHide: true });
      }
      const manager = await current() ?? await ready(signal);
      return manager.run(args, cwd, signal);
    }
    const state = await loadState(home);
    const data = registry(await readFile(manifest, 'utf8'));
    const overview = view(data, state, home, manifest);
    if (action === 'capabilities') return capabilities(data, overview, args, auto);
    const dryRun = args.includes('--dry-run');
    if (action === 'lang') {
      const [verb = 'list', name, ...options] = args.filter(arg => arg !== '--dry-run');
      if (verb === 'list' && !name && !dryRun) return overview.ast();
      if (!name || !['info', 'doctor', 'ensure', 'install'].includes(verb) ||
        (dryRun && !['ensure', 'install'].includes(verb)) || (verb === 'info' && options.length)) {
        throw new Error('Usage: pm lang list | info LANGUAGE | doctor/ensure/install LANGUAGE [CAPABILITY ...] [--dry-run]');
      }
      const language = overview.ast(name)[0];
      const plan = languagePlan(data, overview, name, options, sysPath);
      if (dryRun) return { dryRun, ...plan };
      if (verb === 'info') {
        const names = [...new Set(Object.values(language.capabilities).flat())];
        const providers = names.map(name => {
          if (name.startsWith('system:')) return { name, path: plan.system[name.slice(7)], systemOnly: true };
          const { id, status, commands, reason, installed } = overview.info(resolveItem(data.catalog, name));
          return { name, id, commands, status, reason, installed };
        });
        return { ...language, providers, plan };
      }
      const issues = [...plan.issues];
      for (const [command, path] of Object.entries(plan.system)) {
        try { await exec(path, versionArgs(command), { cwd, timeout: 5000, signal, windowsHide: true }); }
        catch (error) { signal?.throwIfAborted(); issues.push(`${command}: ${String(error).slice(0, 300)}`); }
      }
      if (verb !== 'doctor') {
        if (issues.length) throw new Error(issues.join('; '));
        if (plan.packages.length) {
          const { active } = await update(verb, plan.packages, signal);
          return { ...plan, ...activationResult(state.active, active) };
        }
        return plan;
      }
      for (const id of plan.packages) {
        const { status } = overview.info(resolveItem(data.catalog, id));
        if (status !== 'available') issues.push(`${id}: ${status}`);
      }
      if (state.active && plan.packages.length && !issues.length) {
        const manager = await current();
        if (!manager || manager.status.modules !== state.active.status.modules || manager.status.venv !== state.active.status.venv) {
          throw new Error('PM generation changed; retry lang doctor');
        }
        if (plan.selected.includes('parser')) {
          const parser = await astDiagnostics(manager, language);
          issues.push(...parser.issues);
        }
        for (const id of plan.packages) {
          const item = resolveItem(data.catalog, id);
          const command = item.commands[0];
          if (!command) continue;
          try {
            const timeout = AbortSignal.timeout(10_000);
            await manager.run([command, ...versionArgs(command)], cwd, signal ? AbortSignal.any([signal, timeout]) : timeout);
          } catch (error) {
            signal?.throwIfAborted();
            issues.push(`${command}: ${String(error).slice(0, 300)}`);
          }
        }
      }
      return { ...plan, issues, ok: issues.length === 0 };
    }
    if (action === 'gc' || action === 'clean') {
      if (args.some(s => s !== '--dry-run')) throw new Error(`Usage: pm ${action} [--dry-run]`);
      return withInstallLock(home, async () => clean(home, await loadState(home), action, dryRun), signal);
    }
    if (action === 'doctor') return state.active ? check(state.active) : { ok: false, issues: ['Not installed; use pm sync'] };
    if (action === 'ast' && args[0] === 'doctor' && state.active) {
      const languages = overview.ast(args[1]);
      const manager = restoreManager(state.active.status, state.active.environment, system);
      return Promise.all(languages.map(language => astDiagnostics(manager, language)));
    }
    if (action === 'outdated' || (action === 'update' && dryRun)) {
      const selected = compatible(data.catalog, state.active?.preferences ?? data.catalog.defaults);
      const items = planned(data.catalog, selected);
      const manager = action === 'outdated' ? await current() : undefined;
      return {
        dryRun: true, checks: manager ? await outdated(manager, items, signal) : undefined,
        packages: items.map(item => ({
          id: item.id, constraint: item.version,
          current: state.active?.installed[item.id], pinned: /^(==)?\d+(\.\d+){1,}/.test(item.version)
        }))
      };
    }
    if (action === 'remove' && dryRun) {
      const selected = changeSelection(data.catalog, compatible(data.catalog, state.active?.preferences ?? data.catalog.defaults), args.filter(x => x !== '--dry-run'), true);
      const kept = new Set(planned(data.catalog, selected).map(i => i.id));
      return { dryRun, selected, removed: Object.entries(state.active?.installed ?? {}).filter(([id]) => !kept.has(id)) };
    }
    const ast = action === 'ast' && args[0] === 'install';
    if (!ast && !['install', 'ensure', 'remove', 'sync', 'repair', 'reinstall', 'rollback', 'update'].includes(action)) return overview.query(action, args);
    if (ast && args.length !== 2) throw new Error('Usage: pm ast install LANGUAGE');
    if (!ast && ['install', 'ensure', 'remove'].includes(action) && !args.length) throw new Error(`Usage: pm ${action} NAME | --group GROUP`);
    if (!ast && !['install', 'ensure', 'remove'].includes(action) && args.length) throw new Error(`Unexpected argument: ${args[0]}`);
    const lang = ast ? overview.ast(args[1])[0] : undefined;
    if (lang?.reason) throw new Error(lang.reason);
    const published = await update(ast ? 'ensure' : action, lang ? ['@ast-grep/napi', ...lang.packages] : args, signal);
    const g = published.active;
    return { ...activationResult(state.active, g), ...view(data, published, home, manifest).status() };
  }
  return { ready, launcher, current, execute, resolveOnDemand, fallback, summary, close: lease.close };
}
