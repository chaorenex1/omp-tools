import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LspClient, OpenFile } from '@oh-my-pi/pi-coding-agent/lsp/types';
import { inside } from './activation';

type Capture = { start: number; end: number; text: string };
type Match = { path: string; start: number; end: number; captures: Record<string, Capture>; sha256?: string };
type Guard = { capture: string; definition?: { path: string; line: number; column?: number }; type?: string };
type Position = { line: number; character: number };
type Encoding = 'utf-8' | 'utf-16' | 'utf-32';

const identifier = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const index = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function sourceLines(bytes: Buffer): number[] {
  const lines = [0];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10) i++;
    if (bytes[i] === 10 || bytes[i] === 13) lines.push(i + 1);
  }
  return lines;
}

function verifyCapture(bytes: Buffer, { start, end, text }: Capture) {
  if (!index(start) || !index(end) || end <= start || end > bytes.length ||
      (bytes[start] & 0xc0) === 0x80 || (bytes[end] & 0xc0) === 0x80 ||
      typeof text !== 'string' || !identifier.test(text) || bytes.toString('utf8', start, end) !== text) {
    throw new Error('capture is not an identifier at the recorded UTF-8 range');
  }
}

function capturePosition(bytes: Buffer, lines: number[], start: number, encoding: Encoding): Position {
  let line = 0, high = lines.length;
  while (high - line > 1) {
    const mid = line + Math.floor((high - line) / 2);
    if (lines[mid] <= start) line = mid;
    else high = mid;
  }
  const lineStart = lines[line];
  let character = start - lineStart;
  if (encoding !== 'utf-8') {
    if (encoding === 'utf-16') character = bytes.toString('utf8', lineStart, start).length;
    else {
      character = 0;
      for (let i = lineStart; i < start; i++) if ((bytes[i] & 0xc0) !== 0x80) character++;
    }
  }
  return { line, character };
}

const position = (value: unknown): value is Position => record(value) && index(value.line) && index(value.character);
const compare = (a: Position, b: Position) => a.line - b.line || a.character - b.character;
const range = (value: unknown): value is { start: Position; end: Position } =>
  record(value) && position(value.start) && position(value.end) && compare(value.start, value.end) <= 0;

async function definitionMatches(response: unknown, expected: NonNullable<Guard['definition']>): Promise<boolean> {
  const locations = Array.isArray(response) ? response : [response];
  if (response === null || !locations.length) throw new Error('LSP returned no definition');
  let resolved: string | undefined;
  let matches = false;
  for (const location of locations) {
    if (!record(location)) throw new Error('invalid LSP definition location');
    const link = 'targetUri' in location;
    const uri = link ? location.targetUri : location.uri;
    const selection = link ? location.targetSelectionRange : location.range;
    if (typeof uri !== 'string' || !uri.startsWith('file:') || !range(selection) || (link && (
      !range(location.targetRange) || compare(location.targetRange.start, selection.start) > 0 ||
      compare(selection.end, location.targetRange.end) > 0 ||
      (location.originSelectionRange !== undefined && !range(location.originSelectionRange))
    ))) throw new Error('invalid or non-file LSP definition location');
    if (/[?#]/.test(uri)) throw new Error('invalid LSP definition URI');
    const path = await realpath(fileURLToPath(uri));
    const line = selection.start.line + 1;
    const column = selection.start.character + 1;
    const key = JSON.stringify([path, line, column]);
    if (resolved !== undefined && key !== resolved) throw new Error('LSP returned ambiguous definitions');
    resolved = key;
    matches = path === expected.path && line === expected.line && (expected.column === undefined || column === expected.column);
  }
  return matches;
}

const hoverFence = /^(`{3,}|~{3,})[^\r\n]*\r?\n([\s\S]*?)\r?\n\1(?:\r?\n|$)/;

function hoverText(value: unknown): string | undefined {
  let text: string;
  if (typeof value === 'string') text = value.trim();
  else if (record(value) && typeof value.value === 'string' &&
    (value.kind === 'plaintext' || value.kind === 'markdown' || typeof value.language === 'string')) text = value.value.trim();
  else return undefined;
  return text;
}

function hoverType(response: unknown, name: string, at: Position): string {
  if (!record(response) || (response.range !== undefined && (!range(response.range) ||
      compare(response.range.start, at) > 0 || compare(at, response.range.end) >= 0))) {
    throw new Error('LSP returned no valid hover for the capture');
  }
  const parts = Array.isArray(response.contents) ? response.contents : [response.contents];
  const symbol = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Read only a leading signature, never a type name in explanatory text or later code examples.
  const signature = new RegExp(String.raw`^(?:\([\w ]+\)[ \t]+)?(?:(?:const|let|var|readonly|static)[ \t]+)*(?:[$\p{ID_Continue}]+\.)*${symbol}[ \t]*:[ \t]*(.+)$`, 'u');
  const types = new Set<string>();
  for (const [i, part] of parts.entries()) {
    const text = hoverText(part);
    if (!text) throw new Error('invalid LSP hover content');
    const code = hoverFence.exec(text);
    const type = signature.exec((code?.[2] ?? text).trim())?.[1].trim();
    if (!type && i > 0 && typeof part === 'string' && !code) continue; // Legacy MarkedString[] prose.
    if (!type) throw new Error('LSP hover does not report an unambiguous identifier type');
    types.add(type);
  }
  if (types.size !== 1) throw new Error('LSP hover does not report an unambiguous identifier type');
  return types.values().next().value!;
}

/** Return original match indices proved by the operator's configured project-aware language server. */
export async function filterMatches(cwd: string, matches: Match[], guard: Guard, signal?: AbortSignal): Promise<number[]> {
  if (!guard.capture || (guard.definition === undefined && guard.type === undefined) ||
      (guard.type !== undefined && (typeof guard.type !== 'string' || !guard.type.trim()))) {
    throw new Error('Semantic guard requires a capture and a definition or exact type');
  }
  const target = guard.definition;
  if (target !== undefined && (typeof target?.path !== 'string' || !target.path || !index(target.line) || target.line === 0 ||
      (target.column !== undefined && (!index(target.column) || target.column === 0)))) {
    throw new Error('Semantic guard definition requires a path and one-based line and optional column');
  }
  signal?.throwIfAborted();
  if (!matches.length) return [];
  cwd = resolve(cwd);
  // Loading the SDK is unnecessary for PM calls that do not use semantic guards.
  const [config, servers, lsp, settings, policy, uri, trust] = await Promise.all([
    import('@oh-my-pi/pi-coding-agent/lsp/config'), import('@oh-my-pi/pi-coding-agent/lsp/servers'),
    import('@oh-my-pi/pi-coding-agent/lsp/client'), import('@oh-my-pi/pi-coding-agent/config/settings'),
    import('@oh-my-pi/pi-coding-agent/lsp/settings'), import('@oh-my-pi/pi-coding-agent/lsp/uri'),
    import('@oh-my-pi/pi-utils/project-trust'),
  ]);
  if (!trust.isProjectTrusted()) throw new Error('Cannot verify semantic guard: the workspace is not trusted');
  const scope = settings.findScopedSettings(cwd);
  if (scope && !policy.cfgLspEnabled.get(scope)) throw new Error('Cannot verify semantic guard: LSP is disabled');
  const sources = scope ? policy.cfgOperatorLspSources.get(scope) : { localBinaries: false, projectConfig: false };
  const lspConfig = config.getConfig(cwd, sources);
  const timeoutMs = (scope ? policy.cfgLspRequestTimeout.get(scope) : 10) * 1000;
  const root = await realpath(cwd);
  const expected = target && { ...target, path: await realpath(resolve(root, target.path)) };
  const type = guard.type?.trim();
  const files = new Map<string, {
    bytes: Buffer; lines: number[]; digest?: string; client: LspClient; uri: string;
    document: OpenFile; version: number; encoding: Encoding;
  }>();
  const accepted: number[] = [];

  for (const [i, match] of matches.entries()) {
    signal?.throwIfAborted();
    try {
      const capture = Object.hasOwn(match.captures, guard.capture) ? match.captures[guard.capture] : undefined;
      if (!capture) throw new Error(`missing capture ${guard.capture}`);
      const full = resolve(root, match.path);
      if (!inside(root, full)) throw new Error('file is outside the workspace');
      const path = await realpath(full);
      if (!inside(root, path)) throw new Error('file is outside the workspace');
      let file = files.get(path);
      if (!file) {
        if (!(await stat(path)).isFile()) throw new Error('not a regular source file');
        const bytes = await readFile(path, { signal });
        const digest = match.sha256 === undefined ? undefined : createHash('sha256').update(bytes).digest('hex');
        if (match.sha256 !== undefined && digest !== match.sha256) throw new Error('source changed since the AST match');
        verifyCapture(bytes, capture);
        const text = decoder.decode(bytes);
        const candidates = servers.getLspServersForFile(lspConfig, path).filter(([, server]) => servers.isProjectAwareLspServer(server));
        if (!candidates.length) throw new Error(config.describeMissingServers(lspConfig, path));
        const starting = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
        let client: LspClient | undefined;
        for (const [, server] of candidates) {
          const candidate = await lsp.getOrCreateClient(server, cwd, timeoutMs, starting);
          if ((!expected || lsp.supportsMethod(candidate, 'definitionProvider', 'textDocument/definition')) &&
              (!type || lsp.supportsMethod(candidate, 'hoverProvider', 'textDocument/hover'))) {
            client = candidate;
            break;
          }
        }
        if (!client) throw new Error('no project-aware LSP server supports the requested predicates');
        const advertisedEncoding = client.serverCapabilities?.positionEncoding;
        const encoding = advertisedEncoding === undefined ? 'utf-16' : advertisedEncoding;
        if (encoding !== 'utf-8' && encoding !== 'utf-16' && encoding !== 'utf-32') {
          throw new Error('unsupported LSP position encoding');
        }
        const documentUri = uri.fileToUri(path);
        await lsp.syncContent(client, path, text, starting);
        const document = client.openFiles.get(documentUri);
        if (!document) throw new Error('LSP document was not synchronized');
        const { version } = document;
        await lsp.waitForProjectLoaded(client, starting);
        await lsp.reconcileOpenFilesFromDisk(client, starting, documentUri);
        starting.throwIfAborted();
        file = { bytes, digest, lines: sourceLines(bytes), client, uri: documentUri, document, version, encoding };
        files.set(path, file);
      } else verifyCapture(file.bytes, capture);
      if (match.sha256 !== undefined &&
          (file.digest ??= createHash('sha256').update(file.bytes).digest('hex')) !== match.sha256) {
        throw new Error('source changed since the AST match');
      }
      const { bytes, lines, client, uri: documentUri, document, version, encoding } = file;
      const params = {
        textDocument: { uri: documentUri },
        position: capturePosition(bytes, lines, capture.start, encoding),
      };
      const query = async (method: string) => {
        if (client.openFiles.get(documentUri) !== document || document.version !== version) {
          throw new Error('LSP document changed during verification');
        }
        const response = await lsp.sendRequest(client, method, params, signal, timeoutMs);
        if (client.openFiles.get(documentUri) !== document || document.version !== version) {
          throw new Error('LSP document changed during verification');
        }
        return response;
      };
      if (expected && !await definitionMatches(await query('textDocument/definition'), expected)) continue;
      if (type && hoverType(await query('textDocument/hover'), capture.text, params.position) !== type) continue;
      accepted.push(i);
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Cannot verify semantic guard for ${match.path} (match ${i + 1}): ${message}`, { cause: error });
    }
  }
  for (const [path, file] of files) {
    if (!(await readFile(path, { signal })).equals(file.bytes)) {
      throw new Error(`Cannot verify semantic guard: ${path} changed during verification`);
    }
  }
  signal?.throwIfAborted();
  return accepted;
}
