import { resolveItem, type Item } from './catalog';
import type { registry, view } from './registry';

const topics = {
  ast: 'Structural search and rewrites',
  lsp: 'Definitions, references, and symbol-aware renames',
};

const hostLsp = 'Use the OMP lsp tool for symbol identity and project-wide rename. Preparing a server package does not configure or connect OMP to it.';
const structural = 'Use OMP ast_grep for structural search and ast_edit for rewrites. Review the diff before applying. AST matches do not establish symbol identity.';
const refactoring = 'For guarded structural rewrites, use the OMP pm tool action refactor, not a standalone command. See pm help refactor for preview and apply.';

export function capabilities(data: ReturnType<typeof registry>, overview: ReturnType<typeof view>, args: string[], auto = true) {
  if (args.length > 1) throw new Error('Usage: pm capabilities [TOPIC]');
  const { catalog, languages } = data;
  const groups = overview.groups();
  if (!args.length) return {
    groups: groups.map(({ name, description, optional, enabled }) => ({ name, description, optional, enabled })),
    languages: languages.map(({ name, extensions }) => ({ name, extensions })),
    topics: Object.entries(topics).map(([name, description]) => ({ name, description })),
  };

  const usePackages = 'Use pm run COMMAND [ARGS...] or importName in the matching Eval runtime. ' +
    (auto ? 'Use ensure for temporary preparation or install to keep a selection.' : 'Automatic installs disabled; use explicit install.');
  const topic = args[0].toLowerCase();
  const find = (id: string) => resolveItem(catalog, id);
  const details = new Map<string, ReturnType<typeof overview.info>>();
  function info(item: Item) {
    let detail = details.get(item.id);
    if (!detail) {
      detail = overview.info(item);
      details.set(item.id, detail);
    }
    return detail;
  }
  function unsupportedDependency(id: string): { id: string; reason: string | undefined } | undefined {
    for (const dependency of catalog.requires[id] ?? []) {
      const { status, reason } = info(find(dependency));
      if (status === 'unsupported') return { id: dependency, reason };
      const nested = unsupportedDependency(dependency);
      if (nested) return nested;
    }
  }
  function tool(item: Item) {
    const { id, name, kind, status, reason, commands, importName, description } = info(item);
    const entry = { id, name, kind, status, ...(description && { description }), ...(reason && { reason }) };
    if (kind === 'builtin') return { ...entry, hostTool: name };
    const requires = catalog.requires[id];
    const blockedBy = status === 'unsupported' ? undefined : unsupportedDependency(id);
    const missing = status === 'disabled' || status === 'not-installed';
    return { ...entry, commands, ...(importName && importName !== '-' && { importName }),
      ...(requires && { requires }), ...(blockedBy && { blockedBy }),
      ...(missing && !blockedBy && { prepare: { ...(auto && { ensure: `pm ensure ${id}` }), install: `pm install ${id}` } }),
    };
  }
  function provider(name: string) {
    if (name.startsWith('system:')) {
      const command = name.slice(7);
      return { provider: name, name: command, kind: 'system', status: 'unverified', commands: [command],
        guidance: `System only: provide ${command} on PATH. PM does not install or check it here.` };
    }
    return { provider: name, ...tool(find(name)) };
  }

  if (topic === 'ast') {
    const grammarIds = new Set(languages.flatMap(language => language.packages));
    const tools = catalog.items.filter(item => grammarIds.has(item.id) ||
      (item.capabilities.includes('code') && item.name !== 'lsp')).map(tool);
    return { topic, description: topics.ast, tools, guidance: [structural, hostLsp, usePackages,
      'Use omp-ast in JavaScript Eval or omp_ast in Python Eval. See pm help ast for examples and pm capabilities LANGUAGE for parser availability.'] };
  }
  if (topic === 'lsp') {
    const providers = new Set(languages.flatMap(language => language.capabilities.lsp ?? []));
    const builtin = catalog.items.find(item => item.kind === 'builtin' && item.name === 'lsp');
    return { topic, description: topics.lsp, tools: [...(builtin ? [tool(builtin)] : []), ...[...providers].map(provider)],
      guidance: [hostLsp, 'Use pm capabilities LANGUAGE to compare that language’s server providers in preference order.', usePackages] };
  }
  const group = groups.find(entry => entry.name === topic);
  if (group) {
    const { name, description, optional, enabled, packages } = group;
    const guidance = [usePackages];
    if (topic === 'code') guidance.push(structural, hostLsp);
    if (topic === 'refactor') guidance.push('Use the dedicated libraries in Eval for language-aware transformations.', structural, hostLsp, refactoring);
    return { topic: name, description, optional, enabled, tools: packages.map(id => tool(find(id))), guidance };
  }

  const key = topic.replace(/^\./, '');
  const language = languages.find(item => item.name === key || item.extensions.includes(key));
  if (!language) throw new Error('Unknown PM capability topic; use pm capabilities to list groups and languages.');
  const { name, extensions, js, python, reason } = overview.ast(language.name)[0];
  const engines = [find('@ast-grep/napi'), ...language.packages.map(find)];
  const native = language.python && catalog.items.find(item => item.id === 'ast-grep-py');
  const parser = { js, python, ...(reason && { reason }), tools: (native ? [...engines, native] : engines).map(tool),
    ...(js === 'not-installed' && engines.every(item => info(item).status !== 'unsupported' && !unsupportedDependency(item.id)) &&
      { prepare: auto ? `pm ast install ${name}` : `pm lang install ${name} parser` }),
  };
  const roles = Object.fromEntries(Object.entries(language.capabilities).map(([role, names]) => [role, names.map(provider)]));
  return { topic: name, extensions, capabilities: { ...roles, parser },
    guidance: [usePackages, 'Use pm help ast for structural search or rewriting examples. For LSP, choose one server and configure OMP separately.'] };
}
