import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detect, parse } from "./index.js";

const MAX_FILES = 1_000;
const MAX_MATCHES = 1_000;
const DEFAULT_MATCHES = 100;
const MAX_BYTES = 1024 * 1024;
const excluded = new Set([
  ".git", ".hg", ".svn", ".cache", ".venv", "venv", "__pycache__", ".tox", ".nox",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", "node_modules", "vendor", "dist", "build",
  "out", "target", "coverage", ".next", ".nuxt", ".output", ".svelte-kit", ".turbo", ".parcel-cache",
]);
const plainText = new Set([".txt", ".text", ".md", ".markdown", ".rst", ".adoc", ".log", ".csv", ".tsv"]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const standaloneFormatters = new Map([
  ["python", "ruff"], ["typescript", "biome"], ["javascript", "biome"], ["tsx", "biome"],
  ["jsx", "biome"], ["go", "gofmt"], ["rust", "rustfmt"],
]);
const formatterArgs = new Map([
  ["ruff", full => ["format", "--stdin-filename", full, "-"]],
  ["biome", full => ["format", `--stdin-file-path=${full}`]],
  ["gofmt", () => []],
  ["rustfmt", () => ["--emit", "stdout"]],
]);
let formatters;

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const sameVersion = (a, b) => sameFile(a, b) && a.mode === b.mode && a.size === b.size &&
  a.mtimeMs === b.mtimeMs;
const message = error => String(error.message ?? error);

function limit(value, ceiling, name) {
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
    throw new RangeError(`${name} must be an integer from 1 to ${ceiling}`);
  }
  return value;
}

function canonicalRoot(root) {
  // Match the host's async realpath, including expansion of Windows 8.3 names.
  const full = fs.realpathSync.native(root);
  if (!fs.statSync(full).isDirectory()) throw new Error("Workspace root must be a directory");
  return full;
}

function allowedPart(name) {
  return name && name !== "." && !/[\\:\x00-\x1f]|[. ]$/.test(name) && !excluded.has(name.toLowerCase());
}

function relativeParts(relative) {
  if (typeof relative !== "string") throw new TypeError("Workspace paths must be relative strings");
  const parts = relative.split("/");
  if (!parts.every(allowedPart)) throw new Error(`Excluded or unsafe workspace path: ${relative}`);
  return parts;
}

function pathKey(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function checkedEntry(full, label, directory) {
  const stat = fs.lstatSync(full);
  if (!(directory ? stat.isDirectory() : stat.isFile()) || pathKey(fs.realpathSync.native(full)) !== pathKey(full)) {
    throw new Error(`Not a regular workspace ${directory ? "directory" : "file"}: ${label}`);
  }
  return stat;
}

function checkedPath(root, relative, directory = false) {
  const full = path.join(root, ...relativeParts(relative));
  return { full, stat: checkedEntry(full, relative, directory) };
}

/** List regular files as slash-separated paths relative to root. */
export function scan(root, { include = () => true, maxFiles = MAX_FILES } = {}) {
  return scanRoot(canonicalRoot(root), include, limit(maxFiles, MAX_FILES, "maxFiles"));
}

function scanRoot(root, include, maxFiles) {
  const files = [];
  const dirs = [""];
  while (dirs.length) {
    const relative = dirs.pop();
    const full = relative ? checkedPath(root, relative, true).full : root;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      if (!allowedPart(entry.name)) continue;
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) dirs.push(name);
      else if (entry.isFile() && include(name)) {
        if (files.length === maxFiles) throw new RangeError(`Workspace exceeds maxFiles (${maxFiles})`);
        files.push(name);
      }
    }
  }
  return files.sort();
}

function snapshot(root, relative) {
  const { full, stat } = checkedPath(root, relative);
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  const fd = fs.openSync(full, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    const { stat: current } = checkedPath(root, relative);
    if (!opened.isFile() || !sameFile(opened, stat) || !sameFile(opened, current)) {
      throw new Error(`Workspace file changed while opening: ${relative}`);
    }
    if (opened.size > MAX_BYTES) throw new RangeError(`File exceeds ${MAX_BYTES} bytes: ${relative}`);
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const received = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!received) break;
      length += received;
    }
    const content = bytes.subarray(0, length);
    const sha256 = digest(content);
    const after = checkedEntry(full, relative, false);
    if (length !== opened.size || !sameVersion(opened, after) || opened.ctimeMs !== after.ctimeMs) {
      throw new Error(`Workspace file changed while reading: ${relative}`);
    }
    return { full, stat: after, bytes: content, sha256 };
  } finally {
    fs.closeSync(fd);
  }
}

function decode(bytes, relative) {
  if (bytes.includes(0)) throw new Error(`Not a UTF-8 text file: ${relative}`);
  try {
    return utf8.decode(bytes);
  } catch {
    throw new Error(`Not a UTF-8 text file: ${relative}`);
  }
}

function encode(text, relative) {
  if (typeof text !== "string" || !text.isWellFormed() || text.includes("\0")) {
    throw new Error(`Invalid UTF-8 replacement for ${relative}`);
  }
  return Buffer.from(text, "utf8");
}

function boundary(bytes, offset) {
  return offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80;
}

function prepareEdits(bytes, edits, relative) {
  const sorted = edits.slice().sort((left, right) => left.start - right.start || left.end - right.end);
  const parts = [];
  let previousStart = -1;
  let end = 0;
  let size = bytes.length;
  for (const { start, end: next, replacement } of sorted) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(next) || start < 0 || next < start ||
        next > bytes.length || !boundary(bytes, start) || !boundary(bytes, next)) {
      throw new Error(`Invalid UTF-8 byte range for ${relative}`);
    }
    if (start < end || start === previousStart) throw new Error(`Overlapping edits for ${relative}`);
    const insert = encode(replacement, relative);
    size += insert.length - (next - start);
    parts.push(bytes.subarray(end, start), insert);
    previousStart = start;
    end = next;
  }
  if (size > MAX_BYTES) throw new RangeError(`Edited file exceeds ${MAX_BYTES} bytes: ${relative}`);
  parts.push(bytes.subarray(end));
  return { sorted, parts, size };
}

function changedSpan(before, after) {
  let start = 0;
  const shared = Math.min(before.length, after.length);
  while (start < shared && before[start] === after[start]) start++;
  while (!boundary(before, start) || !boundary(after, start)) start--;
  let suffix = 0;
  while (suffix < shared - start && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  while (!boundary(before, before.length - suffix) || !boundary(after, after.length - suffix)) suffix--;
  return { start, end: before.length - suffix, replacement: utf8.decode(after.subarray(start, after.length - suffix)) };
}

function diffFor(relative, before, after) {
  const oldLines = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const newLines = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let first = 0;
  const shared = Math.min(oldLines.length, newLines.length);
  while (first < shared && oldLines[first] === newLines[first]) first++;
  let suffix = 0;
  while (suffix < shared - first && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
  const lastOld = oldLines.length - suffix;
  const lastNew = newLines.length - suffix;
  const start = Math.max(0, first - 3);
  const context = Math.min(3, suffix);
  const range = length => `${length ? start + 1 : start},${length}`;
  const line = (marker, text) => marker + text + (text.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
  return `--- a/${relative}\n+++ b/${relative}\n@@ -${range(lastOld + context - start)} +${range(lastNew + context - start)} @@\n` +
    oldLines.slice(start, first).map(text => line(" ", text)).join("") +
    oldLines.slice(first, lastOld).map(text => line("-", text)).join("") +
    newLines.slice(first, lastNew).map(text => line("+", text)).join("") +
    oldLines.slice(lastOld, lastOld + context).map(text => line(" ", text)).join("");
}

/**
 * Prepare a read-only, serializable edit plan. Raw edits carry {path,start,end,replacement,sha256?}
 * with half-open UTF-8 byte offsets and an optional source checksum. A synchronous rewrite(source, path) returns
 * {text,diff,count?,edits?}. File-local edits are replayed to verify text. Without
 * explicit edits, the plan records one span from the first to the last changed byte.
 */
export function preview(root, rewriteOrEdits, {
  include = () => true, maxFiles = MAX_FILES, maxMatches = DEFAULT_MATCHES, format = true,
} = {}) {
  root = canonicalRoot(root);
  limit(maxFiles, MAX_FILES, "maxFiles");
  limit(maxMatches, MAX_MATCHES, "maxMatches");
  const rewrite = typeof rewriteOrEdits === "function" ? rewriteOrEdits : undefined;
  const raw = new Map();
  let paths;
  if (rewrite) {
    paths = scanRoot(root, include, maxFiles);
  } else {
    if (!Array.isArray(rewriteOrEdits)) throw new TypeError("Expected a rewrite function or an array of edits");
    if (rewriteOrEdits.length > maxMatches) throw new RangeError(`Workspace exceeds maxMatches (${maxMatches})`);
    for (const { path: relative, start, end, replacement, sha256 } of rewriteOrEdits) {
      relativeParts(relative);
      if (!include(relative)) throw new Error(`File does not match include: ${relative}`);
      let file = raw.get(relative);
      if (!file) raw.set(relative, file = { edits: [], sha256 });
      if (sha256 !== undefined) {
        if (file.sha256 !== undefined && sha256 !== file.sha256) throw new Error(`Stale edit input: ${relative}`);
        file.sha256 = sha256;
      }
      file.edits.push({ start, end, replacement });
    }
    if (raw.size > maxFiles) throw new RangeError(`Workspace exceeds maxFiles (${maxFiles})`);
    paths = [...raw.keys()].sort();
  }

  const files = [];
  const seen = new Set();
  let count = 0;
  for (const relative of paths) {
    const { bytes, full, sha256 } = snapshot(root, relative);
    const key = pathKey(full);
    if (seen.has(key)) throw new Error(`Duplicate target: ${relative}`);
    seen.add(key);
    const input = raw.get(relative);
    if (input?.sha256 !== undefined && input.sha256 !== sha256) throw new Error(`Stale edit input: ${relative}`);
    const source = decode(bytes, relative);
    let edits, diff, matches, output, changed;
    if (rewrite) {
      const result = rewrite(source, relative);
      if (!result || typeof result.diff !== "string") throw new TypeError(`Expected {text, diff} for ${relative}`);
      changed = result.text !== source;
      const ranges = result.edits;
      if (ranges !== undefined && !Array.isArray(ranges)) throw new TypeError(`Expected an edit array for ${relative}`);
      matches = result.count ?? (ranges?.length ?? Number(changed));
      if (!Number.isSafeInteger(matches) || matches < Math.max(Number(changed), ranges?.length ?? 0)) {
        throw new RangeError(`Invalid match count for ${relative}`);
      }
      if (count + matches > maxMatches) throw new RangeError(`Workspace exceeds maxMatches (${maxMatches})`);
      output = changed ? encode(result.text, relative) : bytes;
      if (output.length > MAX_BYTES) throw new RangeError(`Edited file exceeds ${MAX_BYTES} bytes: ${relative}`);
      if (ranges !== undefined) {
        const { sorted, parts, size } = prepareEdits(bytes, ranges, relative);
        if (!Buffer.concat(parts, size).equals(output)) throw new Error(`Rewrite edits do not reproduce text for ${relative}`);
        edits = sorted.map(({ start, end, replacement }) => ({ start, end, replacement }));
      } else if (changed) {
        edits = [changedSpan(bytes, output)];
      }
      diff = result.diff;
    } else {
      const { sorted, parts, size } = prepareEdits(bytes, input.edits, relative);
      output = Buffer.concat(parts, size);
      matches = sorted.length;
      changed = !output.equals(bytes);
      if (changed) {
        edits = sorted;
        diff = diffFor(relative, source, utf8.decode(output));
      }
    }
    count += matches;
    if (!changed) continue;
    // Freeze formatting into the preview: apply never runs a second, possibly different formatter.
    const formatted = format ? formatSource(root, full, output) : { bytes: output, formatter: "disabled" };
    if (formatted.bytes !== output) {
      output = formatted.bytes;
      if (output.equals(bytes)) continue;
      edits = [changedSpan(bytes, output)];
      diff = diffFor(relative, source, utf8.decode(output));
    }
    files.push({ path: relative, sha256, resultSha256: digest(output), edits, diff, count: matches,
      ...(formatted.formatter && { formatter: formatted.formatter }) });
  }
  return { root, maxMatches, count, files };
}

function configuredFormatter(language) {
  const raw = process.env.OMP_PM_LANGUAGES || process.env.PI_OMP_PM_LANGUAGES;
  if (!raw) return standaloneFormatters.get(language);
  if (formatters?.raw !== raw) {
    formatters = { raw, byLanguage: new Map(JSON.parse(raw).map(def => [def.name, def.formatter])) };
  }
  return formatters.byLanguage.get(language);
}

function formatSource(root, full, bytes) {
  const language = detect(full);
  if (!language) return { bytes };
  if (process.env.OMP_PM_AST_FORMAT === "0" || process.env.PI_OMP_PM_AST_FORMAT === "0") {
    return { bytes, formatter: "disabled" };
  }
  const name = configuredFormatter(language);
  const args = formatterArgs.get(name);
  if (!args) return { bytes, formatter: "unsupported" };
  const executable = Bun.which(name, { PATH: process.env.PATH });
  if (!executable) return { bytes, formatter: `${name}: unavailable` };
  const text = decode(bytes, full);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const result = spawnSync(executable, args(full), {
    cwd: root, input: text.slice(bom.length), timeout: 5000, maxBuffer: MAX_BYTES, windowsHide: true,
  });
  try {
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.toString().trim() || `exit ${result.status}`);
    let formatted = decode(result.stdout, full);
    if (!formatted.trim() && text.trim()) throw new Error("empty formatter output");
    if (text.includes("\r\n") && !/(?<!\r)\n/.test(text)) formatted = formatted.replace(/\r?\n/g, "\r\n");
    const output = encode(bom + formatted, full);
    if (output.length > MAX_BYTES) throw new Error("formatter output too large");
    if (!output.equals(bytes)) return { bytes: output, formatter: `${name}: formatted` };
    return { bytes, formatter: `${name}: unchanged` };
  } catch (error) {
    return { bytes, formatter: `${name}: failed: ${String(error.message).slice(0, 240)}` };
  }
}

// Native ast_edit has already committed its rewrite. Guard the second write
// against concurrent changes using the same snapshot rules as workspace apply.
export function finishNativeEdit(root, relative) {
  root = canonicalRoot(root);
  const current = snapshot(root, relative);
  const { bytes, formatter } = formatSource(root, current.full, current.bytes);
  if (bytes !== current.bytes) {
    const temps = [];
    try {
      const parent = checkedParent(current.full);
      const staged = stage(parent, current.stat.mode, bytes, temps);
      checkStage(staged);
      checkedVersion(root, relative, current);
      publish(staged, current.full);
    } catch (error) {
      const [warning] = cleanupTemps(temps);
      if (warning) throw new Error(`${message(error)}; ${warning}`, { cause: error });
      throw error;
    }
  }
  return { path: current.full, sha256: digest(bytes), formatter: formatter ?? "unsupported" };
}

function checkedSnapshot(root, file) {
  const current = snapshot(root, file.path);
  if (current.sha256 !== file.sha256) throw new Error(`Stale edit plan: ${file.path}`);
  return current;
}

function checkedVersion(root, relative, expected, published = false) {
  const current = snapshot(root, relative);
  if (current.sha256 !== expected.sha256 || !sameVersion(current.stat, expected.stat)) {
    throw new Error(`${published ? "File changed after apply" : "Stale edit plan"}: ${relative}`);
  }
  return current;
}

function plannedOutput(bytes, file) {
  const { parts, size } = prepareEdits(bytes, file.edits, file.path);
  const output = Buffer.concat(parts, size);
  if (digest(output) !== file.resultSha256) throw new Error(`Edits do not reproduce the preview for ${file.path}`);
  return output;
}

function validateSyntax(relative, source, output, hasErrors) {
  const language = detect(relative);
  if (!language) {
    if (plainText.has(path.extname(relative).toLowerCase())) return;
    throw new Error(`No parser or plain-text format recognized for ${relative}`);
  }
  if (hasErrors(source, language)) throw new SyntaxError(`Original source has syntax errors: ${relative}`);
  if (hasErrors(utf8.decode(output), language)) throw new SyntaxError(`Edited source has syntax errors: ${relative}`);
  return language;
}

function checkedParent(full) {
  const directory = path.dirname(full);
  return { directory, stat: checkedEntry(directory, directory, true) };
}

function checkParent(parent) {
  const { directory, stat } = parent;
  if (!sameFile(stat, checkedEntry(directory, directory, true))) {
    throw new Error(`Workspace directory changed: ${directory}`);
  }
}

function stage(parent, mode, bytes, temps) {
  checkParent(parent);
  const temp = path.join(parent.directory, `.omp-edit-${randomUUID()}`);
  const fd = fs.openSync(temp, "wx", 0o600);
  const staged = { parent, temp, stat: undefined, consumed: false };
  temps.push(staged);
  try {
    staged.stat = fs.fstatSync(fd);
    fs.writeFileSync(fd, bytes);
    fs.fchmodSync(fd, mode & 0o7777);
    staged.stat = fs.fstatSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return staged;
}

function checkStage(staged) {
  checkParent(staged.parent);
  const stat = fs.lstatSync(staged.temp);
  if (!sameVersion(stat, staged.stat) || stat.ctimeMs !== staged.stat.ctimeMs) {
    throw new Error(`Staged edit changed: ${staged.temp}`);
  }
}

function publish(staged, full) {
  fs.renameSync(staged.temp, full);
  staged.consumed = true;
}

function cleanupTemps(temps) {
  const warnings = [];
  for (const { consumed, retained, parent, temp, stat } of temps) {
    if (consumed || retained) continue;
    try {
      checkParent(parent);
      const current = fs.lstatSync(temp, { throwIfNoEntry: false });
      if (!current) continue;
      if (stat && !sameFile(current, stat)) throw new Error("Staged path was replaced");
      fs.rmSync(temp, { force: true });
    } catch (error) {
      warnings.push(`Could not remove ${temp}: ${message(error)}`);
    }
  }
  return warnings;
}

/**
 * Validate and stage every replacement before publishing any. If publishing fails,
 * restore in reverse order, but only while a target still matches our replacement.
 */
export function apply(plan, options) {
  return applyPlan(plan, options, (source, language) => parse(source, language).hasErrors());
}

function applyPlan(plan, { maxMatches = plan.maxMatches, notify = true } = {}, hasErrors) {
  const ceiling = Math.min(limit(maxMatches, MAX_MATCHES, "maxMatches"), limit(plan.maxMatches, MAX_MATCHES, "plan.maxMatches"));
  if (!Array.isArray(plan.files) || plan.files.length > MAX_FILES || !Number.isSafeInteger(plan.count) ||
      plan.count < 0 || plan.count > ceiling) throw new RangeError("Invalid or over-limit workspace plan");
  const root = canonicalRoot(plan.root);
  if (root !== plan.root) throw new Error("Workspace root changed after preview");

  const seen = new Set();
  let count = 0;
  const files = plan.files.map(file => ({ path: file?.path, status: "not_applied" }));
  const targets = plan.files.map((file, index) => {
    try {
      const { bytes, ...original } = checkedSnapshot(root, file);
      const key = pathKey(original.full);
      if (seen.has(key)) throw new Error(`Duplicate target: ${file.path}`);
      seen.add(key);
      if (!Array.isArray(file.edits) || !Number.isSafeInteger(file.count) || !file.edits.length ||
          file.edits.length > file.count || (count += file.count) > plan.count) throw new RangeError("Invalid or over-limit file edits");
      const language = validateSyntax(file.path, decode(bytes, file.path), plannedOutput(bytes, file), hasErrors);
      return { file, original, formatter: language ? file.formatter ?? "not requested" : undefined };
    } catch (error) {
      Object.assign(files[index], { status: "rejected", error: message(error) });
    }
  });
  if (targets.includes(undefined)) return { ok: false, files };

  const temps = [];
  const staged = [];
  let index = 0;
  let applied = 0;
  let ok = true;
  try {
    for (; index < targets.length; index++) {
      const { file, original } = targets[index];
      const { full, bytes, stat } = checkedVersion(root, file.path, original);
      const parent = checkedParent(full);
      const next = stage(parent, stat.mode, plannedOutput(bytes, file), temps);
      // The last replacement cannot need a rollback: nothing is published after it.
      const backup = index < targets.length - 1 ? stage(parent, stat.mode, bytes, temps) : undefined;
      staged.push({ next, backup });
    }
    for (index = 0; index < targets.length; index++) {
      const { file, original } = targets[index];
      const { next } = staged[index];
      checkStage(next);
      checkedVersion(root, file.path, original);
      publish(next, original.full);
      applied++;
    }
  } catch (error) {
    ok = false;
    Object.assign(files[index], { status: "failed", error: message(error) });
    for (let i = applied - 1; i >= 0; i--) {
      const { file, original } = targets[i];
      const { next, backup } = staged[i];
      try {
        checkStage(backup);
        backup.retained = true;
        try {
          checkedVersion(root, file.path, { sha256: file.resultSha256, stat: next.stat }, true);
        } catch (conflict) {
          Object.assign(files[i], { status: "rollback_conflict", error: message(conflict), recoveryPath: backup.temp });
          continue;
        }
        publish(backup, original.full);
        files[i].status = "rolled_back";
      } catch (failure) {
        Object.assign(files[i], { status: "rollback_failed", error: message(failure),
          ...(backup.retained && { recoveryPath: backup.temp }) });
      }
    }
  }
  const warnings = cleanupTemps(temps);
  if (ok) {
    const dir = notify && process.env.PI_OMP_PM_AST_RECEIPTS;
    const receipts = [];
    for (const [i, { file, original, formatter }] of targets.entries()) {
      files[i].status = "applied";
      if (formatter !== undefined) {
        files[i].formatter = formatter;
        if (dir) receipts.push({ path: original.full, sha256: file.resultSha256, formatter });
      }
    }
    if (dir && receipts.length) {
      const temp = path.join(dir, `${import.meta.main ? "py" : "js"}-${Date.now()}-${randomUUID()}`);
      let fd;
      try {
        fd = fs.openSync(temp, "wx", 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify(receipts));
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(temp, `${temp}.json`);
      } catch (error) {
        warnings.push(`LSP notification failed: ${message(error)}`);
        if (fd !== undefined) {
          try {
            fs.rmSync(temp, { force: true });
          } catch (cleanup) {
            warnings.push(`Could not remove ${temp}: ${message(cleanup)}`);
          }
        }
      }
    }
  }
  return { ok, files, ...(warnings.length && { warning: warnings.join("; ") }) };
}

// Python's facade answers callbacks in the caller's process, including syntax
// checks with the grammars already available to that interpreter.
if (import.meta.main) {
  let pending = Buffer.alloc(0);
  const readMessage = () => {
    const chunks = [];
    while (true) {
      const newline = pending.indexOf(10);
      if (newline !== -1) {
        const last = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        return JSON.parse((chunks.length ? Buffer.concat([...chunks, last]) : last).toString("utf8"));
      }
      if (pending.length) chunks.push(pending);
      const buffer = Buffer.allocUnsafe(65536);
      const received = fs.readSync(0, buffer, 0, buffer.length, null);
      if (!received) throw new Error("Workspace caller closed its input");
      pending = buffer.subarray(0, received);
    }
  };
  const send = message => {
    const bytes = Buffer.from(JSON.stringify(message) + "\n");
    for (let sent = 0; sent < bytes.length;) sent += fs.writeSync(1, bytes, sent, bytes.length - sent);
  };
  const callback = (name, args) => {
    send({ callback: name, args });
    const response = readMessage();
    if ("error" in response) throw new Error(response.error);
    return response.value;
  };
  try {
    const { operation, root, edits, plan, options } = readMessage();
    if (options.include) options.include = relative => callback("include", [relative]);
    let value;
    switch (operation) {
      case "scan": value = scan(root, options); break;
      case "preview": value = preview(root, edits ?? ((source, relative) => callback("rewrite", [source, relative])), options); break;
      case "apply": value = applyPlan(plan, options, (source, language) => callback("hasErrors", [source, language])); break;
      default: throw new Error(`Unknown workspace operation: ${operation}`);
    }
    send({ value });
  } catch (error) {
    send({ error: String(error.message ?? error) });
  }
}
