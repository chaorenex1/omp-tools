import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readCatalog, resolveItem, selectPackages, type Catalog, type Item, type Selection } from './catalog';
import { target } from './mise';
import { languageProfile } from './languages';
import type { State } from './state';

export function registry(text: string) {
  const catalog = readCatalog(text);
  const parsed = Bun.TOML.parse(text);
  const table = 'vars' in parsed && typeof parsed.vars === 'object' ? parsed.vars : {};
  const vars = Object.fromEntries(Object.entries(table ?? {}).filter((pair): pair is [string,string] => typeof pair[1] === 'string'));
  function dictionary(name: string): Record<string, string> {
    return Object.fromEntries((vars[name]?.match(/\S+/g) ?? []).map(pair => pair.split('=')));
  }
  const extensions = dictionary('omp_extensions');
  for (const key of Object.keys(vars)) {
    if (key.startsWith('omp_lang_') && !Object.hasOwn(catalog.languages, key.slice(9))) {
      throw new Error(`Unknown AST language for ${key}`);
    }
  }
  const languages = Object.entries(catalog.languages).map(([name, packages]) => ({
    name, packages, extensions: extensions[name]?.split(',') ?? [],
    ...languageProfile(catalog, name, vars[`omp_lang_${name}`] ?? ''),
    python: vars.omp_native_python?.split(/\s+/).includes(name) ?? false,
    js: vars.omp_native_js?.split(/\s+/).includes(name) ?? false,
  }));
  // omp_desc_* also describes individual packages; only declared groups belong in startup context.
  const descriptions: Record<string, string> = Object.create(null);
  for (const key of Object.keys(vars)) {
    const name = /^omp_(?:cap|builtin|group)_(.+)$/.exec(key)?.[1];
    if (name) descriptions[name] = vars[`omp_desc_${name}`] ?? '';
  }
  return { catalog, descriptions, languages, imports: dictionary('omp_imports') };
}

export function planned(catalog: Catalog, selection: Selection) {
  const plan = selectPackages(catalog, selection);
  return catalog.items.filter(i => plan.binaries.has(i.id) || Object.hasOwn(plan.javascript, i.id) ||
    (i.kind === 'python' && plan.python.includes(i.id + i.version)));
}

export function compatible(catalog: Catalog, selection: Selection) {
  const valid = new Set(catalog.items.map(i => i.id));
  return {
    groups: selection.groups.filter(name => Object.hasOwn(catalog.groups, name)),
    packages: selection.packages.filter(id => valid.has(id)),
    excluded: selection.excluded.filter(id => valid.has(id)),
  };
}

export function changeSelection(catalog: Catalog, before: Selection, args: string[], remove: boolean): Selection {
  const groups = new Set(before.groups), packages = new Set(before.packages), excluded = new Set(before.excluded);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--group' || Object.hasOwn(catalog.groups, args[i])) {
      const group = args[i] === '--group' ? args[++i] : args[i];
      if (!Object.hasOwn(catalog.groups, group)) throw new Error(`Unknown PM group: ${group}`);
      if (remove) groups.delete(group); else groups.add(group);
      continue;
    }
    const item = resolveItem(catalog, args[i]);
    if (item.reason && !remove) throw new Error(`${item.id}: ${item.reason}`);
    if (remove) {
      packages.delete(item.id);
      if (!item.groups.length) excluded.add(item.id);
    } else {
      packages.add(item.id); excluded.delete(item.id);
    }
  }
  const next = { groups: [...groups].sort(), packages: [...packages].sort(), excluded: [...excluded].sort() };
  selectPackages(catalog, next);
  return next;
}

export function view(data: ReturnType<typeof registry>, state: State, home: string, manifest: string) {
  const { catalog } = data;
  const { active, previous, failure } = state;
  const selection = active?.preferences ?? catalog.defaults;
  const effective = compatible(catalog, selection);
  const enabled = new Set(planned(catalog, effective));
  const stale = [...selection.groups, ...selection.packages, ...selection.excluded].filter(id =>
    ![...effective.groups, ...effective.packages, ...effective.excluded].includes(id));
  const busy = existsSync(join(home, 'install.lock'));
  const installed = active?.installed ?? {};
  const interpreter = active && join(active.status.venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  function info(item: Item) {
    const record = installed[item.id];
    const filtered = active && item.kind === 'python' && item.version.includes(';') && !active.status.python.includes(item.id + item.version) &&
      (!item.groups.length || item.groups.some(group => active.selection.groups.includes(group)) || active.selection.packages.includes(item.id));
    const missingCommand = item.commands.some(command => {
      const path = active?.status.binaries[command];
      return path ? !existsSync(path) : item.kind === 'javascript' || item.kind === 'python';
    });
    const status = item.reason || filtered ? 'unsupported' : item.kind === 'builtin' ? 'unverified' :
      record ? !missingCommand && existsSync(record.path) && (item.id !== 'python' || (interpreter && existsSync(interpreter))) ? 'available' : 'broken' :
      !enabled.has(item) ? 'disabled' : busy ? 'preparing' : 'not-installed';
    return { ...item, reason: item.reason ?? (filtered ? `Excluded by interpreter marker: ${item.version}` : undefined),
      importName: item.kind === 'python' ? data.imports[item.id] ?? item.name.replaceAll('-', '_') :
      item.kind === 'javascript' ? item.name : undefined, status, installed: record, enabled: enabled.has(item) };
  }
  function groups() {
    return Object.entries(data.descriptions).map(([name, description]) => ({ name, description,
      optional: Object.hasOwn(catalog.groups, name), enabled: !Object.hasOwn(catalog.groups, name) || selection.groups.includes(name),
      packages: catalog.items.filter(item => item.capabilities.includes(name) || item.groups.includes(name)).map(item => item.id),
    }));
  }
  function status() {
    const broken = active && (!existsSync(active.status.mise) ||
      !interpreter || !existsSync(interpreter) ||
      Object.values(active.status.binaries).some(path => !existsSync(path)) || Object.values(installed).some(r => !existsSync(r.path)));
    return { state: busy ? 'preparing' : !active ? 'not-installed' : broken ? 'broken' : 'available',
      platform: target.id, failure, stale, manifest, selection, active: active?.status, previous: previous?.status, installed };
  }
  function ast(name?: string) {
    const list = data.languages.map(lang => {
      const deps = ['@ast-grep/napi', ...lang.packages].map(id => info(resolveItem(catalog, id)));
      const reason = deps.find(d => d.reason)?.reason;
      const js = !reason && deps.every(d => d.status === 'available');
      const native = lang.python && installed['ast-grep-py'] && existsSync(installed['ast-grep-py'].path);
      return { ...lang, reason, js: js ? lang.js ? 'native' : 'dynamic' : reason ? 'unsupported' : 'not-installed',
        python: native ? 'native' : js ? 'bridge' : 'unavailable', installed: js || !!native };
    });
    if (!name) return list;
    const id = name.toLowerCase().replace(/^\./, '');
    const match = list.find(l => l.name === id || l.extensions.includes(id));
    if (!match) throw new Error(`Unknown AST language: ${name}`);
    return [match];
  }
  function query(action: string, args: string[]) {
    switch (action) {
      case 'status': return status();
      case 'groups': return groups();
      case 'list': return catalog.items.filter(i => !args.length || [...i.groups, ...i.capabilities].includes(args.at(-1)!)).map(info);
      case 'search': return catalog.items.filter(i => [i.id,i.description,...i.commands,...i.groups,...i.capabilities].join(' ')
        .toLowerCase().includes(args.join(' ').toLowerCase())).map(info);
      case 'info': case 'which': {
        const item = resolveItem(catalog, args[0]);
        const entry = info(item);
        const python = item.id === 'python' ? interpreter : undefined;
        const command = item.commands.includes(args[0]) ? args[0] : item.commands[0];
        return { ...entry, path: python ?? active?.status.binaries[command] ?? entry.installed?.path };
      }
      case 'ast': {
        const [verb = 'list', name] = args;
        if (verb === 'list') return ast();
        if (verb === 'installed') return ast().filter(l => l.installed);
        if (verb === 'doctor') return ast(name);
        if (verb === 'info' && name) return ast(name)[0];
        throw new Error('Usage: pm ast list | installed | info LANGUAGE | doctor | install LANGUAGE');
      }
      default: throw new Error(`Unknown PM action: ${action}`);
    }
  }
  return { status, groups, query, ast, info };
}
