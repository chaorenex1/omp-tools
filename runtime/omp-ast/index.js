import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';

const aliases = new Map(Object.entries({ ts: 'typescript', js: 'javascript', py: 'python', rs: 'rust' }));
const defaults = [
  { name: 'typescript', extensions: ['ts', 'mts', 'cts'], js: true, packages: [] },
  { name: 'tsx', extensions: ['tsx'], js: true, packages: [] },
  { name: 'javascript', extensions: ['js', 'mjs', 'cjs'], js: true, packages: [] },
  { name: 'jsx', extensions: ['jsx'], js: true, packages: [] },
  { name: 'python', extensions: ['py', 'pyi'], js: false, packages: ['@ast-grep/lang-python'] },
  { name: 'go', extensions: ['go'], js: false, packages: ['@ast-grep/lang-go'] },
  { name: 'rust', extensions: ['rs'], js: false, packages: ['@ast-grep/lang-rust'] },
];
let catalog;
const backends = new Map();
const installing = new Map();
const localRequire = createRequire(import.meta.url);
const run = promisify(execFile);

function pmEnv(name) {
  return process.env[`OMP_PM_${name}`] || process.env[`PI_OMP_PM_${name}`];
}

function astError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function selectedCatalog() {
  const raw = pmEnv('LANGUAGES');
  if (!catalog || catalog.raw !== raw) {
    const definitions = raw ? JSON.parse(raw) : defaults;
    const languages = new Map(definitions.map(def => [def.name, def]));
    const extensions = new Map(definitions.flatMap(({ name, extensions }) =>
      extensions.map(ext => [ext.replace(/^\./, '').toLowerCase(), name])));
    catalog = { raw, languages, extensions };
  }
  return catalog;
}

function languageId(language) {
  const alias = typeof language === 'string' ? language.toLowerCase() : undefined;
  const { languages, extensions } = selectedCatalog();
  const id = languages.has(alias) ? alias : extensions.get(alias) ?? aliases.get(alias);
  if (languages.has(id)) return id;
  throw astError('UNKNOWN_LANGUAGE', `Unknown AST language: ${language ?? '(unspecified)'}. Supported: ${[...languages.keys()].join(', ')}`);
}

export function languages() {
  return [...selectedCatalog().languages.keys()];
}

export function detect(filename) {
  return selectedCatalog().extensions.get(extname(filename).slice(1).toLowerCase());
}

function loadPackage(name, modules, language) {
  let entry;
  try {
    entry = localRequire.resolve(modules ? join(modules, name) : name);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw astError('LANGUAGE_NOT_INSTALLED', `${name} is not installed. Run pm ast install ${language}.`, error);
  }
  try {
    // Compiled Eval can resolve the wrapper but ignore the optional package's .node main.
    if (name === '@ast-grep/napi' && modules) {
      const scope = join(modules, '@ast-grep');
      const prefix = `napi-${process.platform}-${process.arch}`;
      const candidates = readdirSync(scope).filter(dir => dir === prefix || dir.startsWith(`${prefix}-`));
      if (candidates.length === 1) {
        const dir = join(scope, candidates[0]);
        const { main } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (typeof main === 'string' && basename(main) === main && main.endsWith('.node')) return localRequire(join(dir, main));
      }
    }
    return localRequire(entry);
  } catch (error) {
    const causes = [];
    for (let e = error.cause; e && causes.length < 4; e = e.cause) causes.push(e.message ?? String(e));
    throw astError('LANGUAGE_UNAVAILABLE', `Cannot load ${name} for ${language}: ${[error.message, ...causes].join('; ')}`, error);
  }
}

function languageImage(binding, modules, language) {
  const image = Object.keys(localRequire.cache).find(path => path.endsWith('.node') && localRequire.cache[path].exports === binding);
  if (!image || !modules) throw new Error('A managed native @ast-grep/napi binary is required');
  // The addon's language registry is static. One physical image per grammar avoids sharing it
  // with other grammars or consumers, and stays with its PM generation for GC on Windows.
  const directory = join(modules, '.omp-ast', language);
  const target = join(directory, basename(image));
  if (!existsSync(target)) {
    mkdirSync(directory, { recursive: true });
    const temporary = mkdtempSync(join(directory, 'image-'));
    try {
      const staged = join(temporary, basename(image));
      copyFileSync(image, staged);
      try {
        renameSync(staged, target);
      } catch (error) {
        if (!existsSync(target)) throw error;
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  return localRequire(target);
}

function backendFor(language, modules = pmEnv('MODULES')) {
  const installed = backends.get(language);
  if (installed) return installed;
  const { js, packages } = selectedCatalog().languages.get(language);
  const binding = loadPackage('@ast-grep/napi', modules, language);
  let backend = binding;
  if (!js) {
    const grammarPackage = packages.find(pkg => pkg.startsWith('@ast-grep/lang-')) ?? packages[0];
    if (!grammarPackage) throw astError('LANGUAGE_UNAVAILABLE', `No JavaScript grammar declared for ${language}`);
    const grammar = loadPackage(grammarPackage, modules, language);
    try {
      // Read the lazy libraryPath before copying the binding, so missing prebuilds leave no image.
      const registration = { ...grammar };
      backend = languageImage(binding, modules, language);
      backend.registerDynamicLanguage({ [language]: registration });
      backend.parse(language, '');
    } catch (error) {
      throw astError('LANGUAGE_UNAVAILABLE', `Cannot load ${language} on ${process.platform}/${process.arch}: ${error.message}`, error);
    }
  }
  backends.set(language, backend);
  return backend;
}

export async function ensure(language) {
  const id = languageId(language);
  try {
    backendFor(id);
    return id;
  } catch (error) {
    if (error.code !== 'LANGUAGE_NOT_INSTALLED') throw error;
  }
  let pending = installing.get(id);
  if (!pending) {
    const bun = pmEnv('BUN');
    const cli = pmEnv('CLI');
    const command = bun && cli ? [bun, cli] : ['pm'];
    const [executable, ...args] = command;
    const options = bun && cli ? { env: { ...process.env, BUN_BE_BUN: '1' } } : undefined;
    pending = (async () => {
      let stdout;
      try {
        ({ stdout } = await run(executable, [...args, 'ast', 'install', id], options));
      } catch (error) {
        const message = error.stderr?.trim() || error.message;
        const code = /automatic installation\b.*\bdisabled/i.test(message) ? 'AST_INSTALL_DISABLED' : 'AST_INSTALL_FAILED';
        throw astError(code, message, error);
      }
      backendFor(id, JSON.parse(stdout).modules);
      return id;
    })();
    installing.set(id, pending);
  }
  try {
    return await pending;
  } finally {
    installing.delete(id);
  }
}

export function diff(before, after, filename = 'source') {
  if (before === after) return '';
  const modules = pmEnv('MODULES');
  const { createTwoFilesPatch } = localRequire(modules ? join(modules, 'diff') : 'diff');
  return createTwoFilesPatch(`a/${filename}`, `b/${filename}`, before, after, '', '').replace(/^=+\n/, '');
}

function interpolate(template, match, source) {
  return template.replace(/(?<!\$)(\${3}|\$)([A-Z_][A-Z_0-9]*)/g, (token, prefix, capture) => {
    if (prefix === '$') return match.getMatch(capture)?.text() ?? token;
    const nodes = match.getMultipleMatches(capture);
    if (!nodes.length) return '';
    return source.slice(nodes[0].range().start.index, nodes.at(-1).range().end.index);
  });
}

class AstTree {
  #tree;

  constructor(source, language, file) {
    this.source = source;
    this.language = language;
    this.file = file;
    this.#tree = backendFor(language).parse(language, source);
  }

  root() { return this.#tree.root(); }
  find(pattern) { return this.root().find(pattern); }
  findAll(pattern) { return this.root().findAll(pattern); }

  // Native indexes and columns are UTF-16 code units. Normalized indexes/columns are bytes.
  range(node) {
    const { start, end } = node.range();
    const locate = ({ index, line, column }) => ({
      byte: Buffer.byteLength(this.source.slice(0, index)),
      line,
      column: Buffer.byteLength(this.source.slice(index - column, index)),
    });
    return { start: locate(start), end: locate(end) };
  }

  hasErrors() {
    const root = this.root();
    const pending = [root];
    while (pending.length) {
      const node = pending.pop();
      if (node.kind() === 'ERROR' || (node !== root && node.isLeaf() && node.text() === '')) return true;
      for (const child of node.children()) pending.push(child);
    }
    return false;
  }

  rewrite(pattern, replacement) {
    if (this.hasErrors()) throw new SyntaxError(`Cannot rewrite ${this.file ?? this.language}: source has syntax errors`);
    const source = this.source;
    const matches = this.findAll(pattern);
    const edits = [];
    if (!matches.length) return { text: source, diff: '', count: 0, edits };
    const ranges = matches.map(match => {
      const { start, end } = match.range();
      return { start: start.index, end: end.index, match };
    }).sort((a, b) => a.start - b.start);
    const original = Buffer.from(source);
    const parts = [];
    let end = 0, byteEnd = 0;
    for (const range of ranges) {
      if (range.start < end) throw astError('OVERLAPPING_MATCHES', 'Cannot rewrite overlapping AST matches');
      const matched = source.slice(range.start, range.end);
      const inserted = interpolate(replacement, range.match, source);
      if (matched === inserted) continue;
      const byteStart = byteEnd + Buffer.byteLength(source.slice(end, range.start));
      parts.push(original.subarray(byteEnd, byteStart), Buffer.from(inserted));
      byteEnd = byteStart + Buffer.byteLength(matched);
      end = range.end;
      edits.push({ start: byteStart, end: byteEnd, replacement: inserted });
    }
    if (!edits.length) return { text: source, diff: '', count: 0, edits };
    parts.push(original.subarray(byteEnd));
    const text = Buffer.concat(parts).toString();
    if (new AstTree(text, this.language, this.file).hasErrors()) {
      throw new SyntaxError(`Cannot rewrite ${this.file ?? this.language}: result has syntax errors`);
    }
    return { text, diff: diff(source, text, this.file), count: edits.length, edits };
  }
}

export function parse(source, language) {
  return new AstTree(source, languageId(language));
}

export function parseFile(path, language) {
  const detected = language ?? detect(path);
  if (!detected) throw astError('UNKNOWN_LANGUAGE', `Cannot detect the AST language for ${path}; pass a language explicitly.`);
  return new AstTree(readFileSync(path, 'utf8'), languageId(detected), path);
}
