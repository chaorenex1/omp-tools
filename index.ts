import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { resolveJsPackageEnvironment } from '@oh-my-pi/pi-coding-agent/eval/js/package-installer';
import { isRecord, withFileLock } from '@oh-my-pi/pi-utils';
import { refreshShellConfigCache } from '@oh-my-pi/pi-utils/procmgr';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { createControl, runtimeModules } from './src/control';
import { display } from './src/display';
import { linkEvalPackages } from './src/eval-packages';
import type { Manager } from './src/pm';
import { afterEdit } from './src/post-edit';
import { refactorSession } from './src/refactor';

// OMP caches the process spawn environment. Changing it after a Python kernel
// starts also changes OMP's kernel cache key, which would discard its globals.
const pythonOwners = new Set<symbol>();

function commandArgs(text: string) {
  const args: string[] = [];
  let word = '';
  let started = false;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!quote && /\s/.test(ch)) {
      if (started) args.push(word);
      word = '';
      started = false;
      continue;
    }
    started = true;
    if (ch === quote) quote = '';
    else if (!quote && (ch === '"' || ch === "'")) quote = ch;
    else if (ch === '\\' && quote !== "'" && /[\s"'\\]/.test(text[i + 1] ?? '')) word += text[++i];
    else word += ch;
  }
  if (quote) throw new Error('Unclosed quote in /pm arguments');
  if (started) args.push(word);
  return args;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

type RunResult = { stdout: string; stderr: string };

function runText(result: RunResult) {
  return [result.stdout, result.stderr].filter(Boolean).join('\n') || 'Exit 0';
}

export default function(pi: ExtensionAPI) {
  const root = join(dirname(getAgentDir()), 'pm');
  const system = { ...process.env };
  if (system.OMP_PM_ROOT === root && system.OMP_PM_SYSTEM_PATH !== undefined) system.PATH = system.OMP_PM_SYSTEM_PATH;
  const control = createControl(root, warning => pi.logger.warn(warning), system);
  const pythonOwner = Symbol('pm Python Eval');
  const refactor = refactorSession();
  const applied = new Map<string, { previous: string | undefined; value: string }>();
  const linked = new Map<string, string | undefined>();
  let updating = Promise.resolve();
  let stopped = false;
  let receipts: string | undefined;

  function inherited(key: string) {
    const change = applied.get(key);
    return change && process.env[key] === change.value ? change.previous : process.env[key];
  }

  function applyEnvironment(environment: Record<string, string>, cwd: string, manager?: Manager) {
    const overlay: Record<string, string> = {};
    const projectPython = inherited('VIRTUAL_ENV') || inherited('CONDA_PREFIX') ||
      ['.venv', 'venv'].some(dir => existsSync(join(cwd, dir, 'pyvenv.cfg')));
    const privatePythonBin = projectPython && manager && join(manager.status.venv, process.platform === 'win32' ? 'Scripts' : 'bin');
    for (const [key, value] of Object.entries(environment)) {
      if (key.startsWith('OMP_PM_') || key.startsWith('PI_OMP_PM_')) overlay[key] = value;
      else if (key === 'VIRTUAL_ENV') {
        if (!projectPython) overlay[key] = value;
      } else if (key === 'PATH' || key === 'PYTHONPATH' || key === 'NODE_PATH') {
        const original = new Set((system[key] ?? (key === 'PATH' ? system.Path : undefined))?.split(delimiter));
        const additions = value.split(delimiter).filter(path => !original.has(path) &&
          !(key === 'PATH' && (path === control.fallback || (privatePythonBin && !relative(privatePythonBin, path)))));
        const current = inherited(key);
        const parts = key === 'PATH' ? [...additions, current, control.fallback] : [current, ...additions];
        overlay[key] = [...new Set(parts.filter((part): part is string => part !== undefined))].join(delimiter);
      }
    }
    if (receipts) overlay.PI_OMP_PM_AST_RECEIPTS = receipts;
    if (system.OMP_PM_AST_FORMAT === '0') overlay.PI_OMP_PM_AST_FORMAT = '0';
    setEnvironment(overlay);
  }

  function setEnvironment(overlay: Record<string, string>) {
    let changed = false;
    for (const [key, { previous, value }] of applied) {
      if (process.env[key] !== value) {
        applied.delete(key);
      } else if (!(key in overlay)) {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
        applied.delete(key);
        changed = true;
      }
    }
    for (const [key, value] of Object.entries(overlay)) {
      if (process.env[key] === value) continue;
      applied.set(key, { previous: inherited(key), value });
      process.env[key] = value;
      changed = true;
    }
    if (changed) refreshShellConfigCache();
  }

  // Never ready()/install implicitly here: a cold Bash command or either Eval
  // cell can itself be a PM status query, including within an arbitrary script.
  function refresh(ctx: ExtensionContext, packages = false, python = false, reset = false) {
    updating = updating.then(async () => {
      if (stopped) return;
      const canApply = ctx.agent.kind !== 'sub' &&
        (pythonOwners.size === 0 || (reset && pythonOwners.size === 1 && pythonOwners.has(pythonOwner)));
      try {
        if (!canApply && !packages && !linked.size) return;
        const { root: evalRoot } = resolveJsPackageEnvironment(ctx.cwd);
        if (!canApply && !packages && !linked.has(evalRoot)) return;
        const manager = await control.current().catch(error => {
          pi.logger.warn(`PM active environment: ${message(error)}`);
          return undefined;
        });
        const environment = canApply ? manager?.environment ?? await control.launcher() : undefined;
        if (stopped) return;
        if (environment) {
          const previousPath = process.env.PATH;
          applyEnvironment(environment, ctx.cwd, manager);
          if (previousPath !== process.env.PATH && pi.getActiveTools().includes('lsp')) {
            const { configCache } = await import('@oh-my-pi/pi-coding-agent/lsp/config');
            configCache.delete(ctx.cwd);
          }
        }
        const modules = manager?.status.modules;
        if ((packages || linked.has(evalRoot)) && (!linked.has(evalRoot) || linked.get(evalRoot) !== modules)) {
          await mkdir(dirname(evalRoot), { recursive: true });
          await withFileLock(`${evalRoot}.install`, () => linkEvalPackages(
            evalRoot, modules ?? linked.get(evalRoot), Object.keys(manager?.status.javascript ?? {}), runtimeModules,
          ));
          linked.set(evalRoot, modules);
        }
      } finally {
        if (python && !stopped) pythonOwners.add(pythonOwner);
      }
    }).catch(error => pi.logger.warn(`PM activation: ${message(error)}`));
    return updating;
  }

  async function execute(args: string[], ctx: ExtensionContext, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const result = await control.execute(args, ctx.cwd, signal);
    const [action, subcommand] = args;
    const changesEnvironment = ['sync', 'install', 'ensure', 'remove', 'repair', 'reinstall', 'update', 'rollback'].includes(action) ||
      (action === 'ast' && subcommand === 'install') || (action === 'lang' && ['ensure', 'install'].includes(subcommand));
    if (action === 'run' || (changesEnvironment && !args.includes('--dry-run'))) await refresh(ctx);
    return result;
  }

  pi.on('session_start', async (_event, ctx) => {
    if (ctx.agent.kind !== 'sub') receipts ??= await mkdtemp(join(tmpdir(), 'omp-ast-checks-'));
    await refresh(ctx);
  });
  pi.on('session_switch', (_event, ctx) => {
    refactor.clear();
    pythonOwners.delete(pythonOwner);
    return refresh(ctx);
  });
  pi.on('before_agent_start', async event => {
    const summary = await control.summary().catch(error => `OMP PM status unavailable: ${message(error)}`);
    const active = pi.getActiveTools();
    const guidance = [
      summary,
      active.includes('pm') ? 'Use /pm or the pm tool, e.g. {"action":"capabilities","args":["compare"]}.' : 'The pm tool is inactive; use /pm.',
      'Use grep for text; prefer AST over regex for code structure: ast_grep/ast_edit when enabled, omp_ast / omp-ast in Eval. For combined rules see pm help ast.',
      active.includes('lsp')
        ? 'Use LSP for definitions, references and semantic renames. Check post-edit diagnostics.' +
        (active.includes('pm') ? ' For definition/type guards use pm action refactor: preview, review diffs, then apply the token.' : '')
        : 'LSP disabled: no semantic guards or post-edit LSP checks. Do not infer symbol identity from text.',
      'For batch edits review the formatted preview before apply; check rollback conflicts and recoveryPath on failure. Optional: LibCST to preserve Python comments and spacing, ts-morph for TypeScript projects.',
    ];
    return { systemPrompt: [...event.systemPrompt, guidance.join('\n')] };
  });
  pi.on('tool_call', (event, ctx) => {
    if (event.toolName === 'bash' || event.toolName === 'lsp') return refresh(ctx);
    if (event.toolName === 'eval') {
      const input = event.input as { language?: string; reset?: boolean };
      return refresh(ctx, true, input.language === 'py', input.reset === true);
    }
  });
  pi.on('tool_result', async (event, ctx) => {
    if (!['ast_edit', 'resolve', 'bash', 'eval'].includes(event.toolName)) return;
    try {
      const report = await afterEdit(ctx.cwd, event, receipts, pi.getActiveTools().includes('lsp'));
      if (!report) return;
      return {
        content: [...event.content, { type: 'text', text: report.text }],
        details: { ...(isRecord(event.details) ? event.details : {}), astPostEdit: report.results },
      };
    } catch (error) {
      return { content: [...event.content, { type: 'text', text: `AST post-edit unverified: ${message(error)}` }] };
    }
  });
  pi.on('user_bash', (_event, ctx) => refresh(ctx));
  pi.on('user_python', (_event, ctx) => refresh(ctx, false, true));
  pi.on('session_shutdown', async (_event, ctx) => {
    stopped = true;
    refactor.clear();
    pythonOwners.delete(pythonOwner);
    if (ctx.agent.kind !== 'sub') setEnvironment({});
    await updating;
    await control.close();
    if (receipts) await rm(receipts, { recursive: true, force: true });
  });

  pi.registerCommand('pm', {
    description: 'Discover OMP tools: /pm capabilities [task|language], /pm help [topic]. No arguments: offline status.',
    async handler(text, ctx) {
      try {
        const args = commandArgs(text);
        const result = await execute(args, ctx);
        ctx.ui.notify(args[0] === 'run' ? runText(result as RunResult) : display(args[0], result, true), 'info');
      } catch (error) {
        ctx.ui.notify(`PM: ${message(error)}`, 'error');
      }
    },
  });

  const strings = pi.zod.array(pi.zod.string()).nullable().optional();
  pi.registerTool({
    name: 'pm',
    label: 'OMP tools',
    // Keep the host action separate from the executable named pm on the Bash PATH.
    loadMode: 'essential',
    approval: 'exec',
    description: 'Inspect or manage the shared OMP tool environment. No parameters gives offline status. Omit unused fields or pass null. ' +
      'Status, sync and list show summaries; use info NAME for details or Bash for full JSON. ' +
      'Start with capabilities [task|language] or help [topic] for offline guidance (optional argument in args). ' +
      'Other actions: list, groups, info, which, search, status, install, ensure, remove, sync, ast, lang, doctor, ' +
      'repair, reinstall, outdated, update, rollback, clean, gc, run. Pass CLI arguments in args; ' +
      'packages and groups are shorthand for package IDs and repeated --group flags. Use argv alone to run a command in the PM environment. ' +
      'Host action refactor: preview with relative file paths, rule {language,pattern,where?,replacement}, guard {capture,definition? (1-based),type?}. ' +
      'Review all diffs before using action refactor with only args ["apply", token].',
    parameters: pi.zod.object({
      action: pi.zod.string().min(1).nullable().optional(), args: strings, packages: strings, groups: strings, argv: strings,
      paths: strings, rule: pi.zod.object({ language: pi.zod.string(), replacement: pi.zod.string() })
        .passthrough().nullable().optional(),
      guard: pi.zod.object({
        capture: pi.zod.string().min(1), type: pi.zod.string().min(1).optional(),
        definition: pi.zod.object({
          path: pi.zod.string().min(1), line: pi.zod.number().int().positive(),
          column: pi.zod.number().int().positive().optional()
        }).strict().optional(),
      }).strict().nullable().optional(),
    }),
    async execute(_id, { action, args, packages, groups, argv, rule, guard, paths }, signal, _update, ctx) {
      // Some providers fill every field, including an empty rule and its required guard.
      const emptyRule = rule && Object.values(rule).every(value => value === '');
      const hasSelection = packages?.length || groups?.length;
      if (action === 'refactor') {
        if (argv?.length || hasSelection) throw new Error('Refactor does not take PM package or command arguments');
        await refresh(ctx);
        const result = await refactor.run(ctx.cwd, {
          args: args?.length ? args : undefined, paths: paths?.length ? paths : undefined,
          rule: emptyRule ? undefined : rule ?? undefined, guard: emptyRule ? undefined : guard ?? undefined,
        }, pi.getActiveTools().includes('lsp'), signal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      }
      if (paths?.length || (!emptyRule && (rule || guard))) throw new Error('Use action refactor for rules and guards');
      if (argv?.length && (action || args?.length || hasSelection)) throw new Error('Use argv or action/args, not both');
      if (!action && (args?.length || hasSelection)) throw new Error('Specify a PM action');
      const words = argv?.length ? ['run', ...argv] : action
        ? [action, ...(args ?? []), ...(packages ?? []), ...(groups ?? []).flatMap((group: string) => ['--group', group])]
        : [];
      const result = await execute(words, ctx, signal);
      if (words[0] === 'run') {
        const run = result as RunResult;
        return { content: [{ type: 'text', text: runText(run) }], details: { ...run, exitCode: 0 } };
      }
      return { content: [{ type: 'text', text: display(words[0], result) }], details: result };
    },
  });
}
