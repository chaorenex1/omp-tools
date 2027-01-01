import { createHash } from "node:crypto";
import fs from "node:fs";
import { detect, parse } from "./index.js";
import { preview } from "./workspace.js";

/** @typedef {{ context: string, selector?: string, strictness?: "cst" | "smart" | "ast" | "relaxed" | "signature" }} ContextPattern */
/** @typedef {string | Predicates} Predicate */
/** @typedef {string | (Predicates & { stopBy?: "end" | "neighbor", field?: string })} Relation */
/** @typedef {{ pattern?: string | ContextPattern, kind?: string, regex?: string,
 *   inside?: Relation, notInside?: Relation, has?: Relation,
 *   all?: Predicate[], any?: Predicate[], not?: Predicate }} Predicates */
/** @typedef {Predicates & { language: string, where?: Record<string, Predicate>, replacement?: string }} Rule */
/** @typedef {{ include?: (path: string) => boolean, maxFiles?: number, maxMatches?: number, format?: boolean }} Options */
/** @typedef {{ start: number, end: number, text: string }} Span */
/** @typedef {Span & { path: string, language: string, kind: string, sha256: string,
 *   captures: Record<string, Span>, multiCaptures: Record<string, Span> }} Match */

const token = /(?<!\$)(\${1,3})([A-Z_][A-Z_0-9]*)(?![A-Za-z_0-9$])/g;

function object(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

function string(value, label) {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed() || value.includes("\0")) {
    throw new TypeError(`${label} must be a non-empty UTF-8 string`);
  }
  return value;
}

function compileRule(rule) {
  const { language, where, replacement, ...predicates } = object(rule, "Rule");
  const singles = new Set();
  const multiples = new Set();

  function pattern(value) {
    let context = value;
    if (typeof value !== "string") {
      const { context: source, selector, strictness, ...unknown } = object(value, "pattern");
      if (Object.keys(unknown).length) throw new TypeError("Unknown contextual pattern field");
      if (selector !== undefined) string(selector, "pattern.selector");
      if (strictness !== undefined && !["cst", "smart", "ast", "relaxed", "signature"].includes(strictness)) {
        throw new TypeError("Invalid pattern.strictness");
      }
      context = source;
    }
    for (const [, prefix, name] of string(context, "pattern").matchAll(token)) {
      (prefix.length === 3 ? multiples : singles).add(name);
    }
    return value;
  }

  function relation(value) {
    if (typeof value === "string") return { ...predicate(value), stopBy: "end" };
    const { stopBy = "end", field, ...inner } = object(value, "Relation");
    if (stopBy !== "end" && stopBy !== "neighbor") throw new TypeError("Invalid relation.stopBy");
    if (field !== undefined) string(field, "relation.field");
    return { ...predicate(inner), stopBy, ...(field !== undefined && { field }) };
  }

  function predicate(value) {
    if (typeof value === "string") return { pattern: pattern(value) };
    const result = {};
    let notInside;
    for (const [key, child] of Object.entries(object(value, "Predicate"))) {
      switch (key) {
        case "pattern": result.pattern = pattern(child); break;
        case "kind": result.kind = string(child, key); break;
        case "regex":
          if (typeof child !== "string" || !child.isWellFormed() || child.includes("\0")) {
            throw new TypeError("regex must be a UTF-8 string");
          }
          result.regex = child;
          break;
        case "inside": case "has": result[key] = relation(child); break;
        case "notInside": notInside = relation(child); break;
        case "all": case "any":
          if (!Array.isArray(child) || child.length === 0) throw new TypeError(`${key} must be a non-empty predicate array`);
          result[key] = child.map(predicate);
          break;
        case "not": result.not = predicate(child); break;
        default: throw new TypeError(`Unknown predicate: ${key}`);
      }
    }
    if (notInside) result.all = [...(result.all ?? []), { not: { inside: notInside } }];
    if (Object.keys(result).length === 0) throw new TypeError("Rule requires a predicate");
    return result;
  }

  const matcher = { rule: predicate(predicates) };
  const required = where === undefined ? [] : Object.entries(object(where, "where"));
  if (required.length) {
    for (const [name] of required) {
      if (!singles.has(name)) throw new TypeError(`where must name a single capture: ${name}`);
    }
    matcher.constraints = Object.fromEntries(required.map(([name, value]) => [name, predicate(value)]));
  }
  const grammar = parse("", string(language, "language"));
  return { grammar, replacement, matcher, singles, multiples, required: required.map(([name]) => name) };
}

function comment(node) {
  for (let current = node; current; current = current.parent()) {
    if (/(?:^|_)comment$/.test(current.kind())) return true;
  }
  return false;
}

function findMatches(tree, compiled, path, remaining) {
  const source = tree.source;
  const matches = [];
  const spans = [];
  let sha256;
  function span(start, end, details = {}) {
    const value = Object.assign(details, { start, end, text: source.slice(start, end) });
    spans.push(value);
    return value;
  }
  function single(node) {
    const { start, end } = node.range();
    return span(start.index, end.index);
  }
  for (const node of tree.findAll(compiled.matcher)) {
    const { start, end } = node.range();
    if (start.index === end.index || comment(node)) continue;
    const captures = {};
    for (const name of compiled.singles) {
      const captured = node.getMatch(name);
      if (captured) captures[name] = captured;
    }
    // ast-grep constraints alone also accept branches without the named capture.
    if (compiled.required.some(name => !Object.hasOwn(captures, name))) continue;
    if (matches.length === remaining) throw new RangeError("Workspace exceeds maxMatches");
    for (const name of Object.keys(captures)) captures[name] = single(captures[name]);
    const multiCaptures = {};
    for (const name of compiled.multiples) {
      const nodes = node.getMultipleMatches(name);
      if (nodes.length) multiCaptures[name] = span(nodes[0].range().start.index, nodes.at(-1).range().end.index);
    }
    sha256 ??= createHash("sha256").update(source, "utf8").digest("hex");
    matches.push(span(start.index, end.index, { path, language: tree.language, kind: node.kind(), sha256, captures, multiCaptures }));
  }
  if (!spans.length) return matches;
  // The native binding reports UTF-16 indexes. Walk the source only once, even
  // when matches overlap or captures occur outside the main match (inside/has).
  const offsets = new Map();
  for (const { start, end } of spans) {
    offsets.set(start, 0);
    offsets.set(end, 0);
  }
  let previous = 0, byte = 0;
  for (const index of [...offsets.keys()].sort((a, b) => a - b)) {
    byte += Buffer.byteLength(source.slice(previous, index));
    offsets.set(index, byte);
    previous = index;
  }
  for (const value of spans) {
    value.start = offsets.get(value.start);
    value.end = offsets.get(value.end);
  }
  return matches;
}

/** Find structural matches in workspace scope. Ranges are half-open UTF-8 byte offsets.
 * @param {string} root @param {Rule} rule @param {Options} [options] @returns {Match[]} */
export function search(root, rule, options) {
  return searchCompiled(root, compileRule(rule), options);
}

function searchCompiled(root, compiled, { include = () => true, maxFiles, maxMatches = 100 } = {}) {
  const { grammar, matcher } = compiled;
  grammar.find(matcher);
  const language = grammar.language;
  const matches = [];
  // A no-op workspace rewrite shares scanning, symlink checks, file size and UTF-8 validation.
  preview(root, (source, path) => {
    const found = findMatches(parse(source, language), compiled, path, maxMatches - matches.length);
    matches.push(...found);
    return { text: source, diff: "", count: found.length };
  }, { include: path => detect(path) === language && include(path), maxFiles, maxMatches, format: false });
  return matches;
}

function previewCompiled(root, compiled, matches, options) {
  const { replacement, grammar, singles, multiples } = compiled;
  if (typeof replacement !== "string" || !replacement.isWellFormed() || replacement.includes("\0")) {
    throw new TypeError("replacement must be a UTF-8 string");
  }
  if (!Array.isArray(matches)) throw new TypeError("Expected an array of rule matches");
  for (const [, prefix, name] of replacement.matchAll(token)) {
    if (!(prefix.length === 3 ? multiples : singles).has(name)) throw new Error(`Unknown replacement capture: ${name}`);
  }
  const id = grammar.language;
  const edits = matches.map(match => {
    const { path, start, end, sha256, captures, multiCaptures } = match;
    if (match.language !== id || detect(path) !== id) throw new Error(`Rule language mismatch: ${path}`);
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`Missing match digest: ${path}`);
    return { path, start, end, sha256, replacement: replacement.replace(token, (_, prefix, name) => {
      if (prefix.length === 3) return multiCaptures?.[name]?.text ?? "";
      const captured = captures?.[name]?.text;
      if (typeof captured !== "string") throw new Error(`Missing replacement capture ${name}: ${path}`);
      return captured;
    }) };
  });
  return preview(root, edits, options);
}

/** Plan edits for a subset of search results. Neither syntax matching nor writes are repeated.
 * @param {string} root @param {Rule} rule @param {readonly Match[]} matches @param {Options} [options] */
export function previewMatches(root, rule, matches, options) {
  return previewCompiled(root, compileRule(rule), matches, options);
}

/** Find and plan a rule's edits without applying them.
 * @param {string} root @param {Rule} rule @param {Options} [options] */
export function previewRule(root, rule, options) {
  const compiled = compileRule(rule);
  return previewCompiled(root, compiled, searchCompiled(root, compiled, options), options);
}

// Keep include(path) in the calling Python process, as in the workspace facade.
if (import.meta.main) {
  const input = Buffer.allocUnsafe(65_536);
  let pending = Buffer.alloc(0);
  function readMessage() {
    const chunks = [];
    while (true) {
      const newline = pending.indexOf(10);
      if (newline !== -1) {
        const last = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        return JSON.parse((chunks.length ? Buffer.concat([...chunks, last]) : last).toString("utf8"));
      }
      if (pending.length) chunks.push(Buffer.from(pending));
      const n = fs.readSync(0, input, 0, input.length, null);
      if (n === 0) throw new Error("Rules caller closed its input");
      pending = input.subarray(0, n);
    }
  }
  function send(message) {
    const bytes = Buffer.from(JSON.stringify(message) + "\n");
    for (let offset = 0; offset < bytes.length;) offset += fs.writeSync(1, bytes, offset, bytes.length - offset);
  }
  try {
    const { operation, root, rule, matches, options } = readMessage();
    if (options.include) options.include = path => {
      send({ include: path });
      return readMessage().value;
    };
    let value;
    switch (operation) {
      case "search": value = search(root, rule, options); break;
      case "previewRule": value = previewRule(root, rule, options); break;
      case "previewMatches": value = previewMatches(root, rule, matches, options); break;
      default: throw new Error(`Unknown rules operation: ${operation}`);
    }
    send({ value });
  } catch (error) {
    send({ error: String(error.message ?? error) });
  }
}
