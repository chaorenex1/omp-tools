import { target } from './mise';

export type Selection = { groups: string[]; packages: string[]; excluded: string[] };

export type Item = {
  id: string;
  kind: 'binary' | 'python' | 'javascript' | 'builtin';
  name: string;
  commands: string[];
  groups: string[];
  capabilities: string[];
  version: string;
  reason?: string;
  description: string;
};

const bundleOrder = Symbol('bundle order');

export type Catalog = {
  items: Item[];
  groups: Record<string, string>;
  defaults: Selection;
  languages: Record<string, string[]>;
  requires: Record<string, string[]>;
  [bundleOrder]?: string[];
};

function table(value: unknown, key: string): Record<string, unknown> {
  const prototype = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`mise.toml: ${key} must be a table`);
  }
  return value as Record<string, unknown>;
}

function unique(values: string[]) {
  return [...new Set(values)];
}

function checkGroups(groups: Catalog['groups'], selected: string[]) {
  for (const group of selected) {
    if (!Object.hasOwn(groups, group)) throw new Error(`mise.toml: unknown PM group ${group}`);
  }
}

export function readCatalog(text: string, platform = target.id): Catalog {
  const manifest = Bun.TOML.parse(text) as Record<string, unknown>;
  const tools = table(manifest.tools === undefined ? {} : manifest.tools, 'tools');
  const vars = table(manifest.vars === undefined ? {} : manifest.vars, 'vars');
  const [os, arch, libc] = platform.split('-');

  function variable(key: string, type = 'a string') {
    const value = vars[key];
    if (value === undefined || typeof value === 'string') return value;
    throw new Error(`mise.toml: vars.${key} must be ${type}`);
  }
  const split = (value = '') => value.match(/\S+/g) ?? [];
  const words = (key: string) => split(variable(key));
  const lines = (key: string) => (variable(key, 'a multiline string') ?? '').split(/\r?\n/)
    .map(s => s.trim()).filter(s => s && !s.startsWith('#'));

  const items: Item[] = [];
  const byId = new Map<string, Item>();
  const names = new Set<string>();
  const groups: Catalog['groups'] = Object.create(null);
  const members = new Map<string, string[]>();
  const tags = new Map<string, string[]>();
  const builtins = new Map<string, Set<string>>();
  const languages: Catalog['languages'] = Object.create(null);
  const skips = new Map<string, string>();
  for (const key of [`omp_skip_${os}`, ...(libc ? [`omp_skip_${libc}`] : []), `omp_skip_${platform.replaceAll('-', '_')}`]) {
    for (const name of words(key)) skips.set(name, key);
  }
  for (const key of Object.keys(vars)) {
    if (key.startsWith('omp_group_')) {
      const group = key.slice('omp_group_'.length);
      groups[group] = variable(`omp_desc_${group}`) ?? '';
      members.set(group, words(key));
    } else if (key.startsWith('omp_cap_')) {
      tags.set(key.slice('omp_cap_'.length), words(key));
    } else if (key.startsWith('omp_builtin_')) {
      const tag = key.slice('omp_builtin_'.length);
      for (const name of words(key)) {
        let capabilities = builtins.get(name);
        if (!capabilities) builtins.set(name, capabilities = new Set());
        capabilities.add(tag);
      }
    } else if (key.startsWith('omp_ast_')) {
      languages[key.slice('omp_ast_'.length)] = unique(words(key));
    }
  }
  const defaults = { groups: unique(words('omp_groups')), packages: [], excluded: [] };
  checkGroups(groups, defaults.groups);

  function executables(name: string, fallback = '') {
    const commands = unique(split(variable(`omp_exe_${name}_${os}`) ?? variable(`omp_exe_${name}`) ?? fallback));
    if (commands.some(command => !/^[\w][\w.+-]*$/.test(command))) {
      throw new Error(`mise.toml: vars.omp_exe_${name} must contain executable names, not paths or flags`);
    }
    return commands;
  }

  function add(id: string, kind: Item['kind'], name: string, commands: string[], version: string, reason?: string) {
    if (byId.has(id)) throw new Error(`mise.toml: duplicate package ID ${id}`);
    names.add(name);
    const skip = kind === 'builtin' ? undefined : skips.get(id) ?? skips.get(name);
    if (skip) reason = `Skipped on ${platform} by vars.${skip}`;
    const description = variable(`omp_desc_${id}`) ?? (name === id ? '' : variable(`omp_desc_${name}`) ?? '');
    const capabilities = new Set(kind === 'builtin' ? builtins.get(name) : undefined);
    for (const [tag, refs] of tags) {
      if (refs.includes(id) || refs.includes(name)) capabilities.add(tag);
    }
    const itemGroups: string[] = [];
    for (const [group, refs] of members) {
      if (refs.includes(id) || refs.includes(name)) itemGroups.push(group);
    }
    const item = { id, kind, name, commands, groups: itemGroups, capabilities: [...capabilities], version, description,
      ...(reason ? { reason } : {}) };
    items.push(item);
    byId.set(id, item);
  }

  for (const [id, entry] of Object.entries(tools)) {
    if (/^(conda|cargo|go):/.test(id)) throw new Error(`mise.toml: use a prebuilt backend for ${id}`);
    const name = id.split(/[:/]/).at(-1)!;
    let version = entry;
    let reason: string | undefined;
    if (typeof entry !== 'string') {
      const config = table(entry, `tools.${id}`);
      version = config.version;
      const systems = config.os;
      if (systems !== undefined) {
        if (!Array.isArray(systems) || systems.some(system => typeof system !== 'string')) {
          throw new Error(`mise.toml: tools.${id}.os must be a list of systems`);
        }
        if (!systems.includes(os) && !systems.includes(`${os}/${arch}`)) {
          reason = `Not supported on ${platform} (manifest os: ${systems.join(', ')})`;
        }
      }
    }
    if (typeof version !== 'string' || !version.trim()) throw new Error(`mise.toml: tools.${id} needs a version`);
    const commands = executables(name, name);
    if (!commands.length) throw new Error(`mise.toml: tools.${id} needs an executable name`);
    add(id, 'binary', name, commands, version, reason);
  }

  const distributions = new Set<string>();
  for (const requirement of lines('omp_python')) {
    const name = /^[a-z0-9][\w.-]*/i.exec(requirement)?.[0];
    if (!name) throw new Error(`Invalid Python requirement: ${requirement}`);
    const normalized = name.toLowerCase().replace(/[-_.]+/g, '-');
    if (distributions.has(normalized)) throw new Error(`Duplicate Python requirement: ${requirement}`);
    distributions.add(normalized);
    // Preserve extras and markers when producing uv's requirements.
    add(name, 'python', name, executables(name), requirement.slice(name.length));
  }
  const npm = new Set<string>();
  for (const spec of lines('omp_javascript')) {
    const match = /^((?:@[\w-][\w.-]*\/)?[\w-][\w.-]*)@(.+)$/.exec(spec);
    if (!match || npm.has(match[1])) throw new Error(`Expected unique npm package@version: ${spec}`);
    const [, name, version] = match;
    npm.add(name);
    add(name, 'javascript', name, executables(name), version);
  }
  for (const name of builtins.keys()) add(`builtin:${name}`, 'builtin', name, [name], '');

  for (const [group, groupMembers] of members) {
    for (const name of groupMembers) {
      if (!names.has(name) && !byId.has(name)) throw new Error(`mise.toml: unknown package ${name} in PM group ${group}`);
    }
  }
  for (const [tag, packages] of tags) {
    for (const name of packages) {
      if (!names.has(name) && !byId.has(name)) throw new Error(`mise.toml: unknown package ${name} in PM capability ${tag}`);
    }
  }
  for (const [language, packages] of Object.entries(languages)) {
    for (const id of packages) {
      if (!byId.has(id)) throw new Error(`mise.toml: unknown package ${id} for AST language ${language}`);
    }
  }
  const requires: Catalog['requires'] = Object.create(null);
  for (const key of Object.keys(vars)) {
    if (!key.startsWith('omp_requires_')) continue;
    const find = (query: string) => {
      const exact = byId.get(query);
      const matches = exact ? [exact] : items.filter(item => item.name === query);
      if (matches.length !== 1 || matches[0].kind === 'builtin') {
        throw new Error(`mise.toml: ${key}: ${matches.length > 1 ? 'ambiguous' : 'unknown installable'} package ${query}`);
      }
      return matches[0].id;
    };
    const id = find(key.slice('omp_requires_'.length));
    if (Object.hasOwn(requires, id)) throw new Error(`mise.toml: duplicate PM dependency declarations for ${id}`);
    requires[id] = unique(words(key).map(find));
  }
  const checked = new Set<string>();
  const visiting = new Set<string>();
  function checkDependencies(id: string) {
    if (checked.has(id)) return;
    if (visiting.has(id)) throw new Error(`mise.toml: circular PM dependencies: ${[...visiting, id].join(' -> ')}`);
    visiting.add(id);
    for (const dependency of requires[id] ?? []) checkDependencies(dependency);
    visiting.delete(id);
    checked.add(id);
  }
  for (const id of Object.keys(requires)) checkDependencies(id);
  return { items, groups, defaults, languages, requires, [bundleOrder]: unique(words('omp_bundle')) };
}

export function resolveItem(catalog: Catalog, query: string): Item {
  const exact = catalog.items.find(item => item.id === query);
  if (exact) return exact;
  const matches = catalog.items.filter(item => item.name === query || item.commands.includes(query));
  if (matches.length === 1) return matches[0];
  if (matches.length) throw new Error(`Ambiguous PM package ${query}: ${matches.map(item => item.id).join(', ')}`);
  throw new Error(`Unknown PM package ${query}`);
}

function isBase(item: Item) {
  return item.kind === 'binary' && (item.id === 'uv' || item.id === 'python' || item.id === 'bun');
}

export function selectPackages(catalog: Catalog, selection: Selection = catalog.defaults) {
  const groups = unique(selection.groups);
  checkGroups(catalog.groups, groups);
  const enabled = new Set(groups);
  const explicit = new Set(selection.packages);
  const excluded = new Set(selection.excluded);
  const byId = new Map(catalog.items.map(item => [item.id, item]));
  for (const id of [...explicit, ...excluded]) {
    const item = byId.get(id);
    if (!item) throw new Error(`Unknown PM package ${id}`);
    if (item.kind === 'builtin') throw new Error(`PM package ${id} is built in`);
    if (excluded.has(id) && isBase(item)) throw new Error(`Cannot exclude base runtime ${id}`);
  }

  const selected = new Set<string>();
  function include(id: string) {
    if (selected.has(id)) return;
    selected.add(id);
    for (const dependency of catalog.requires[id] ?? []) {
      const { reason } = byId.get(dependency)!;
      if (reason || excluded.has(dependency)) {
        throw new Error(`PM package ${id} requires ${dependency}: ${reason ?? 'explicitly excluded'}`);
      }
      include(dependency);
    }
  }
  for (const item of catalog.items) {
    if (item.kind === 'builtin' || item.reason || excluded.has(item.id)) continue;
    if (isBase(item) || !item.groups.length || item.groups.some(group => enabled.has(group)) || explicit.has(item.id)) {
      include(item.id);
    }
  }

  const binaries = new Map<string, string[]>();
  const disabled: string[] = [];
  const python: string[] = [];
  const javascript: Record<string, string> = Object.create(null);
  const packageCommands = new Map<string, string[]>();
  for (const item of catalog.items) {
    if (!selected.has(item.id)) {
      if (item.kind === 'binary') disabled.push(item.id);
      continue;
    }
    if (item.kind === 'binary') binaries.set(item.id, item.commands);
    else {
      if (item.kind === 'python') python.push(item.id + item.version);
      else javascript[item.id] = item.version;
      if (item.commands.length) packageCommands.set(item.id, item.commands);
    }
  }
  const bundle = (catalog[bundleOrder] ?? []).filter(name => Object.hasOwn(javascript, name));
  return { binaries, disabled, python, javascript, bundle, groups, packageCommands };
}
