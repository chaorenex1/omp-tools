const pages = {
  ast: {
    topic: 'ast',
    summary: 'Search syntax, filter matches, and preview and apply structural edits.',
    commands: ['pm ast list', 'pm ast info ts', 'pm lang ensure ts parser --dry-run', 'pm lang ensure ts parser'],
    notes: [
      'Check parser availability first; run ensure only when needed. Use ast_grep/ast_edit for simple structural tasks and Eval for filtering or custom logic.',
      'The same JSON rule works in both Eval languages. Combine all/any/not with inside/notInside/has; where constrains named captures.',
      'Search and preview do not write source files. Preview includes available formatting by default; these examples turn it off to show only structural edits.',
      'Run apply in a separate cell only after reviewing the diffs. Inspect ok and each file status; write success does not guarantee clean LSP diagnostics.',
      'If a file changed, search and preview again. rolled_back means restored; for rollback_conflict or rollback_failed, compare any recoveryPath backup with the current file and merge or restore manually before deleting the backup.',
    ],
    examples: {
      js: {
        preview: `import { search, previewMatches } from 'omp-ast/rules.js'
const rule = {
  language: 'ts',
  all: [{ kind: 'call_expression' }, { any: ['request($$$ARGS)', 'legacyRequest($$$ARGS)'] }],
  not: { inside: { kind: 'if_statement' } },
  replacement: 'nextRequest($$$ARGS)',
}
const hits = search('.', rule).filter(hit => hit.path.startsWith('src/'))
const plan = previewMatches('.', rule, hits, { format: false })
for (const file of plan.files) console.log(file.path, file.diff)`,
        apply: `import { apply } from 'omp-ast/workspace.js'
console.log(apply(plan))`,
      },
      py: {
        preview: `from omp_rules import search, preview_matches
rule = {
    'language': 'ts',
    'all': [{'kind': 'call_expression'}, {'any': ['request($$$ARGS)', 'legacyRequest($$$ARGS)']}],
    'not': {'inside': {'kind': 'if_statement'}},
    'replacement': 'nextRequest($$$ARGS)',
}
hits = [hit for hit in search('.', rule) if hit['path'].startswith('src/')]
plan = preview_matches('.', rule, hits, format=False)
for file in plan['files']:
    print(file['path'], file['diff'])`,
        apply: `from omp_workspace import apply
print(apply(plan))`,
      },
    },
  },
  refactor: {
    topic: 'refactor',
    summary: 'Choose a structural edit, a semantic guard, or an LSP rename.',
    notes: [
      'Use pm help ast for syntax-only changes and OMP lsp rename for cross-file symbol renames.',
      'Send preview to the host pm tool, not Bash or the Eval PM wrappers. It requires an active LSP tool and resolvable project symbols.',
      'Use explicit workspace-relative file paths with / and a capture name without $. Definition line and optional column are one-based. An optional type guard compares exact reported type text, not assignability.',
      'Review candidates, accepted and all diffs. Substitute the returned token in the separate apply request. Only the latest preview token is valid, and it is single-use. Apply rechecks guards and files; preview again after changes or rejection. Check diagnostics after writing.',
      'Use LibCST for Python edits that preserve comments and formatting; use ts-morph for TypeScript compiler-backed transforms. Query pm lang info py or pm lang info ts first, then explicitly ensure that language’s refactor capability if needed.',
    ],
    preview: {
      action: 'refactor',
      args: ['preview'],
      paths: ['src/client.ts'],
      rule: {
        language: 'ts', pattern: '$FN($$$ARGS)',
        where: { FN: { kind: 'identifier', regex: '^request$' } }, replacement: 'nextRequest($$$ARGS)',
      },
      guard: { capture: 'FN', definition: { path: 'src/api.ts', line: 3 } },
    },
    apply: { action: 'refactor', args: ['apply', '<token from preview>'] },
    examples: {
      js: `import { Project } from 'ts-morph'
const project = new Project({ useInMemoryFileSystem: true })
const file = project.createSourceFile('example.ts', 'const before = 1; console.log(before);')
file.getVariableDeclarationOrThrow('before').rename('after')
console.log(file.getFullText())`,
      py: `import libcst as cst
module = cst.parse_module('before = 1  # keep')
name = module.body[0].body[0].targets[0].target
print(module.deep_replace(name, cst.Name('after')).code)`,
    },
  },
  lang: {
    topic: 'lang',
    summary: 'Find parsers, formatters, linters, runtimes, LSP servers and refactoring providers.',
    commands: ['pm lang list', 'pm lang info py', 'pm lang ensure py lsp=basedpyright --dry-run', 'pm lang ensure py lsp=basedpyright'],
    notes: [
      'list, info and --dry-run do not prepare packages. Run ensure only for missing capabilities; use install instead to persist the selection.',
      'Without explicit capabilities, the plan excludes refactor. Providers and platform limits come from info; system-only tools must already be on PATH.',
      'Use pm lang doctor py lsp=basedpyright to check tools, not to establish that OMP has attached a server.',
    ],
  },
  lsp: {
    topic: 'lsp',
    summary: 'Prepare a language server, then use the OMP lsp tool for symbol-aware work.',
    commands: ['pm lang info ts', 'pm lang ensure ts lsp --dry-run', 'pm lang ensure ts lsp', 'pm lang doctor ts lsp'],
    notes: [
      'Query before ensure; OMP LSP configuration and project markers still determine server selection and attachment.',
      'Use definition, references, and diagnostics in the host lsp tool. Preview rename with apply: false; it writes by default.',
      'Use pm help refactor for rule edits restricted to a definition or reported type rather than a project-wide rename.',
    ],
  },
  capabilities: {
    topic: 'capabilities',
    summary: 'Discover tools by task or language without preparing packages.',
    commands: ['pm capabilities', 'pm capabilities compare', 'pm capabilities ts', 'pm info difftastic'],
    notes: ['A capability is a discovery label, not an install group. Inspect the specific provider before explicitly ensuring it.'],
  },
  bash: {
    topic: 'bash',
    summary: 'Discover and run PM tools from OMP Bash.',
    commands: ['pm capabilities compare', 'pm info difftastic', 'pm ensure difftastic', 'pm run difft --version'],
    notes: [
      'The first two commands are read-only; ensure only if needed. Use pm run to select the current PM environment when the shell PATH is stale.',
      'For the host pm tool, use action and args for discovery, or argv alone to run a command. Use Bash for pipelines and redirection.',
    ],
  },
  js: {
    topic: 'js',
    summary: 'Query PM from JavaScript Eval and import prepared JavaScript packages.',
    example: `import { pm } from 'omp-pm'
console.log(await pm('capabilities', 'ts'))
console.log(await pm('lang', 'ensure', 'ts', 'refactor', '--dry-run'))`,
    notes: ['Both calls are read-only. Remove --dry-run only to explicitly prepare a missing package. See pm help ast for Eval rules.'],
  },
  py: {
    topic: 'py',
    summary: 'Query PM from Python Eval without changing the interpreter.',
    example: `from omp_pm import pm
print(pm('capabilities', 'py'))
print(pm('lang', 'ensure', 'py', 'refactor', '--dry-run'))`,
    notes: [
      'Both calls are read-only. If a package is missing, explicitly prepare it and check restartRequired before resetting a live kernel; pm run python selects the current PM interpreter.',
      'See pm help ast for Eval rules.',
    ],
  },
} as const;

const topics = Object.values(pages).map(({ topic, summary }) => ({ name: topic, summary }));
const usage = 'Usage: pm help [TOPIC]';
const index = {
  topic: 'index' as const,
  summary: 'Offline PM help. Query first; prepare only what is missing.',
  usage,
  next: ['pm capabilities', 'pm lang list', 'pm info NAME'],
  topics,
};

function near(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length > b.length) [a, b] = [b, a];
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

function isTopic(name: string): name is keyof typeof pages {
  return Object.hasOwn(pages, name);
}

export function pmHelp(args: string[]) {
  if (args.length > 1) throw new Error(usage);
  if (!args.length) return index;
  const name = args[0].toLowerCase();
  if (isTopic(name)) return pages[name];
  const suggestions = topics.map(({ name }) => name).filter(topic => near(name, topic));
  const hint = suggestions.length ? `Did you mean ${suggestions.join(' or ')}? ` : '';
  throw new Error(`Unknown help topic ${JSON.stringify(args[0])}. ${hint}Run pm help to list topics.`);
}
