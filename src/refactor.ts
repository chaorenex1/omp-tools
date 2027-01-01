import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { previewMatches, search } from '../runtime/omp-ast/rules.js';
import { apply } from '../runtime/omp-ast/workspace.js';
import { filterMatches } from './semantic';
import { checkApplied } from './post-edit';

type Guard = Parameters<typeof filterMatches>[2];
type Request = {
  args?: string[];
  rule?: Parameters<typeof search>[1];
  guard?: Guard;
  paths?: string[];
};

type Pending = {
  token: string;
  guard: Guard;
  matches: ReturnType<typeof search>;
  plan: ReturnType<typeof previewMatches>;
};

// Keep write authority in the session. Callers can submit a token, never their own edits or root.
export function refactorSession() {
  let pending: Pending | undefined;
  let revision = 0;
  function clear() {
    pending = undefined;
    revision++;
  }
  async function run(cwd: string, { args = ['preview'], paths, rule, guard }: Request, enabled: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!enabled) throw new Error('Semantic refactoring requires the OMP lsp tool');
    const [action, token] = args;
    if (action === 'apply' && token && args.length === 2 && !rule && !guard && !paths) {
      const candidate = pending;
      if (!candidate || token !== candidate.token) throw new Error('Unknown or expired preview token');
      clear();
      const current = revision;
      const { plan, matches, guard } = candidate;
      if (await realpath(cwd) !== plan.root) throw new Error('Workspace changed since preview');
      const accepted = await filterMatches(plan.root, matches, guard, signal);
      signal?.throwIfAborted();
      if (accepted.length !== matches.length || current !== revision) throw new Error('Preview or semantic targets changed; preview again');
      const result = apply(plan, { notify: false });
      const applied = new Set<string>();
      for (const file of result.files) if (file.status === 'applied') applied.add(file.path);
      const receipts = plan.files.filter(file => applied.has(file.path)).map(file => ({
        path: join(plan.root, file.path), sha256: file.resultSha256, formatter: file.formatter ?? 'none',
      }));
      const report = await checkApplied(plan.root, receipts, true);
      return { ...result, diagnostics: report.results };
    }
    if (action !== 'preview' || args.length !== 1 || !rule || !guard || !paths?.length) {
      throw new Error('Provide paths, rule and guard for preview; then only args: ["apply", token]');
    }
    clear();
    const current = revision;
    const targets = new Set(paths);
    const root = await realpath(cwd);
    const options = { include: (path: string) => targets.has(path) };
    const hits = search(root, rule, options);
    const indices = await filterMatches(root, hits, guard, signal);
    signal?.throwIfAborted();
    if (current !== revision) throw new Error('Preview was superseded');
    const matches = indices.map(i => hits[i]);
    const plan = previewMatches(root, rule, matches, options);
    if (plan.files.length) pending = { token: crypto.randomUUID(), matches, guard, plan };
    return { candidates: hits.length, accepted: matches.length, token: pending?.token,
      files: plan.files.map(({ path, diff, formatter }) => ({ path, diff, formatter })) };
  }
  return { run, clear };
}
