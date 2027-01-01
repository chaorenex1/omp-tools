import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath, unlink } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { isRecord } from '@oh-my-pi/pi-utils';
import { finishNativeEdit } from '../runtime/omp-ast/workspace.js';
import { inside } from './activation';

type Receipt = { path: string; sha256: string; formatter: string };
type Outcome = { path: string; formatter: string; diagnostics: string; messages?: string[] };

function appliedFiles(tool: string, details: unknown): string[] {
  if (!isRecord(details)) return [];
  if (tool === 'bash' && Array.isArray(details.toolCommands)) {
    return details.toolCommands.flatMap(call => call.tool === 'resolve' || call.tool === 'ast_edit'
      ? appliedFiles(call.tool, call.inner) : []);
  }
  if (tool === 'resolve' && details.action === 'apply' && details.sourceToolName === 'ast_edit') {
    return appliedFiles('ast_edit', details.sourceResultDetails);
  }
  if (tool !== 'ast_edit' || details.applied !== true || !Array.isArray(details.files)) return [];
  return details.files.filter((file): file is string => typeof file === 'string');
}

// Eval kernels run out of process. Their receipts can request a read-only check,
// never an additional write. Only native applied-file metadata authorizes formatting.
async function takeReceipts(dir: string, language?: string) {
  const latest = new Map<string, Receipt>();
  for (const name of (await readdir(dir)).sort()) {
    if ((language && !name.startsWith(`${language}-`)) || !name.endsWith('.json')) continue;
    const file = join(dir, name);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Invalid AST receipt');
    const rows: unknown = JSON.parse(await readFile(file, 'utf8'));
    await unlink(file);
    if (!Array.isArray(rows)) throw new Error('Invalid AST receipt');
    for (const row of rows) {
      if (typeof row?.path !== 'string' || typeof row.sha256 !== 'string' || typeof row.formatter !== 'string') {
        throw new Error('Invalid AST receipt entry');
      }
      latest.set(row.path, row);
    }
  }
  return latest;
}

async function diagnose(cwd: string, file: Receipt, signal: AbortSignal): Promise<Pick<Outcome, 'diagnostics' | 'messages'>> {
  const path = file.path;
  if (!inside(cwd, path) || relative(path, await realpath(path)) !== '') throw new Error('outside workspace or symlink');
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('not a regular source file or too large');
  const bytes = await readFile(path);
  if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('file changed since apply');
  const [config, servers, diagnostics, settings, policy] = await Promise.all([
    import('@oh-my-pi/pi-coding-agent/lsp/config'), import('@oh-my-pi/pi-coding-agent/lsp/servers'),
    import('@oh-my-pi/pi-coding-agent/lsp/diagnostics'), import('@oh-my-pi/pi-coding-agent/config/settings'),
    import('@oh-my-pi/pi-coding-agent/lsp/settings'),
  ]);
  const scope = settings.findScopedSettings(cwd);
  if (scope && !policy.cfgLspEnabled.get(scope)) return { diagnostics: 'disabled' };
  const sources = scope ? policy.cfgOperatorLspSources.get(scope) : { localBinaries: false, projectConfig: false };
  const matched = config.getServersForFile(config.getConfig(cwd, sources), path);
  if (!matched.length) return { diagnostics: 'unavailable (no matching server)' };
  const minVersions = await diagnostics.captureDiagnosticVersions(cwd, matched, 5000, signal);
  await servers.syncFileContent(path, bytes.toString('utf8'), cwd, matched, signal);
  const expectedDocumentVersions = await diagnostics.captureOpenFileVersions(path, cwd, servers.splitServers(matched).lspServers, signal);
  await servers.notifyFileSaved(path, cwd, matched, signal);
  // OMP treats empty, unversioned reports as provisional during a server's cold-start window.
  const report = await diagnostics.getDiagnosticsForFile(path, cwd, matched, {
    signal, minVersions, expectedDocumentVersions, timeoutMs: diagnostics.DEFERRED_DIAGNOSTICS_WAIT_TIMEOUT_MS + 500,
  });
  if (!report) return { diagnostics: 'unverified (no response)' };
  const answered = new Set(report.server?.split(', '));
  const missing = matched.map(([name]) => name).filter(name => !answered.has(name));
  const summary = missing.length ? `${report.summary}; no response: ${missing.join(', ')}` : report.summary;
  if (!(await readFile(path)).equals(bytes)) return { diagnostics: 'unverified (file changed during check)' };
  return { diagnostics: `${report.server}: ${summary}`, messages: report.messages };
}

export async function afterEdit(cwd: string, event: { toolName: string; input: Record<string, unknown>; details?: unknown },
  dir: string | undefined, enabled: boolean) {
  const files = new Set(appliedFiles(event.toolName, event.details));
  const pending = dir && (event.toolName === 'eval' || event.toolName === 'bash')
    ? await takeReceipts(dir, event.toolName === 'bash' ? undefined : event.input.language === 'py' ? 'py' : 'js')
    : new Map<string, Receipt>();
  if (!pending.size && !files.size) return;
  const root = await realpath(cwd);
  const results: Outcome[] = [];
  for (const name of files) {
    try {
      const receipt = finishNativeEdit(root, relative(cwd, resolve(cwd, name)).split(sep).join('/'));
      pending.set(receipt.path, receipt);
    } catch (error) {
      results.push({ path: name, formatter: `skipped: ${String(error)}`, diagnostics: 'unverified' });
    }
  }
  return checkApplied(root, [...pending.values()], enabled, results);
}

export async function checkApplied(root: string, targets: Receipt[], enabled: boolean, results: Outcome[] = []) {
  const signal = AbortSignal.timeout(15_000);
  for (let start = 0; start < targets.length; start += 4) {
    const batch = targets.slice(start, start + 4);
    results.push(...await Promise.all(batch.map(async file => {
      const entry = { path: relative(root, file.path), formatter: file.formatter };
      try {
        const report = !enabled ? { diagnostics: 'disabled' } : signal.aborted ? { diagnostics: 'unverified (timeout)' }
          : await diagnose(root, file, signal);
        return { ...entry, ...report };
      } catch (error) {
        return { ...entry, diagnostics: `unverified: ${String(error)}` };
      }
    })));
  }
  const text = results.flatMap(row => [`${row.path} | ${row.formatter} | LSP ${row.diagnostics}`, ...(row.messages ?? [])]).join('\n');
  return { results, text: `AST post-edit (${results.length}):\n${text.length > 8000 ? text.slice(0, 8000) + '\n… truncated' : text}` };
}
