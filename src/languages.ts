import { resolveItem, type Catalog } from './catalog';
import type { registry, view } from './registry';

const roles = ['runtime', 'format', 'lint', 'lsp', 'refactor'] as const;
type Role = typeof roles[number];
type Profile = Partial<Record<Role, string[]>>;

export function languageProfile(catalog: Catalog, language: string, spec: string) {
  const capabilities: Profile = {};
  for (const pair of spec.match(/\S+/g) ?? []) {
    const [key, value, extra] = pair.split('=');
    const role = roles.find(r => r === key);
    if (!role || !value || extra !== undefined || capabilities[role]) throw new Error(`Invalid omp_lang_${language}: ${pair}`);
    const entries = value.split(',');
    for (const name of entries) {
      if (name.startsWith('system:')) {
        if (!/^system:[\w.-]+$/.test(name)) throw new Error(`Invalid system command: ${name}`);
      } else if (resolveItem(catalog, name).kind === 'builtin') throw new Error(`Expected a package for ${pair}`);
    }
    capabilities[role] = entries;
  }
  const format = capabilities.format?.[0];
  if (format && !format.startsWith('system:')) {
    const item = resolveItem(catalog, format);
    if (!item.commands.length) throw new Error(`No formatter command for ${format}`);
    return { capabilities, formatter: item.commands.includes(format) ? format : item.commands[0] };
  }
  return { capabilities, formatter: format?.slice(7) };
}

export function languagePlan(data: ReturnType<typeof registry>, overview: ReturnType<typeof view>,
  name: string, requested: string[], path: string) {
  const lang = overview.ast(name)[0];
  const roles = ['parser', ...Object.keys(lang.capabilities)];
  const selected = requested.length ? requested : roles.filter(r => r !== 'refactor');
  const packages = new Set<string>();
  const system: Record<string, string> = {};
  const issues: string[] = [];
  function add(id: string) {
    if (packages.has(id)) return;
    const item = resolveItem(data.catalog, id);
    if (item.reason) issues.push(`${item.name}: ${item.reason}`);
    packages.add(item.id);
    for (const dependency of data.catalog.requires[item.id] ?? []) add(dependency);
  }
  for (const selection of selected) {
    const [role, choice, extra] = selection.split('=');
    if (!roles.includes(role) || extra !== undefined || (choice !== undefined && (!choice || role !== 'lsp'))) {
      throw new Error(`Unknown capability ${selection} for ${lang.name}; choose ${roles.join(', ')}`);
    }
    if (role === 'parser') {
      add('@ast-grep/napi');
      const native = data.catalog.items.find(item => item.id === 'ast-grep-py');
      if (native && !native.reason && data.languages.some(l => l.name === lang.name && l.python)) add(native.id);
      for (const pkg of lang.packages) add(pkg);
      continue;
    }
    let providers = lang.capabilities[role as Role]!;
    if (role === 'lsp') {
      if (choice && !providers.includes(choice)) throw new Error(`Unknown LSP ${choice}; choose ${providers.join(', ')}`);
      const preferred = providers.find(p => p.startsWith('system:') || !resolveItem(data.catalog, p).reason);
      providers = [choice ?? preferred ?? providers[0]];
    }
    for (const provider of providers) {
      if (provider.startsWith('system:')) {
        const command = provider.slice(7);
        const file = Bun.which(command, { PATH: path });
        if (file) system[command] = file;
        else issues.push(`${command}: system-only; install it on PATH`);
      } else add(resolveItem(data.catalog, provider).id);
    }
  }
  return { language: lang.name, selected, packages: [...packages], system, issues };
}
