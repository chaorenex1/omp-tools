import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs, { chmodSync, cpSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { apply, preview, scan } from "../runtime/omp-ast/workspace.js";
import { parse } from "../runtime/omp-ast/index.js";
import { afterEdit } from "../src/post-edit";

const python = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");
const runtime = fileURLToPath(new URL("../runtime", import.meta.url));
const workspaceModule = new URL("../runtime/omp-ast/workspace.js", import.meta.url).href;

const fixtures: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omp-workspace-"));
  fixtures.push(root);
  return root;
}
afterEach(() => {
  for (const root of fixtures.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

const read = (root: string, name: string) => readFileSync(join(root, name), "utf8");
const write = (root: string, name: string, data: string | Buffer) => writeFileSync(join(root, name), data);
const edit = (path: string, start = 0, end = 1, replacement = "B") => ({ path, start, end, replacement });

function linkDirectory(target: string, link: string) {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

test("scans selected files only and refuses explicit paths that bypass the workspace scope", () => {
  const root = fixture();
  const outside = fixture();
  for (const dir of ["src", "node_modules", "dist", ".git"]) {
    mkdirSync(join(root, dir));
    write(root, `${dir}/item.ts`, "A");
  }
  write(root, "a.ts", "A");
  write(root, "README.md", "A");
  write(outside, "foreign.ts", "A");
  linkDirectory(outside, join(root, "external"));
  if (process.platform !== "win32") symlinkSync(join(outside, "foreign.ts"), join(root, "direct.ts"));
  const include = (name: string) => name.endsWith(".ts");
  expect(scan(root, { include })).toEqual(["a.ts", "src/item.ts"]);
  expect(() => scan(root, { include, maxFiles: 1 })).toThrow("maxFiles");
  for (const path of ["external/foreign.ts", "node_modules/item.ts", "../foreign.ts", join(outside, "foreign.ts"), "src/../a.ts", "src\\item.ts"]) {
    expect(() => preview(root, [edit(path)])).toThrow();
  }
  if (process.platform !== "win32") expect(() => preview(root, [edit("direct.ts")])).toThrow();
  expect(() => preview(root, [edit("README.md")], { include })).toThrow("include");
  expect(read(outside, "foreign.ts")).toBe("A");
});

test("plans and applies disjoint UTF-8 byte edits without changing BOM, CRLF or unrelated text", () => {
  const root = fixture();
  const first = "\uFEFF😀 中\r\nkeep\r\n";
  write(root, "one.txt", first);
  write(root, "two.txt", "and end");
  const plan = preview(root, [edit("two.txt", 4, 7, "start"), edit("one.txt", 8, 11, "文"), edit("one.txt", 3, 7, "🙂")]);
  expect(read(root, "one.txt")).toBe(first);
  expect(read(root, "two.txt")).toBe("and end");
  expect(plan.files.map(file => file.path)).toEqual(["one.txt", "two.txt"]);
  expect(plan.files[0].diff).toContain("+\uFEFF🙂 文\r\n keep\r\n");
  expect(plan.files[1].diff).toContain("+and start\n\\ No newline at end of file\n");
  expect(apply(JSON.parse(JSON.stringify(plan)))).toEqual({
    ok: true, files: [{ path: "one.txt", status: "applied" }, { path: "two.txt", status: "applied" }],
  });
  expect(read(root, "one.txt")).toBe("\uFEFF🙂 文\r\nkeep\r\n");
  expect(read(root, "two.txt")).toBe("and start");
  expect(apply(plan)).toMatchObject({ ok: false, files: [{ status: "rejected" }, { status: "rejected" }] });
});

test("rejects a stale target before touching any other file", () => {
  const root = fixture();
  for (const path of ["a.txt", "b.txt"]) write(root, path, "A");
  const plan = preview(root, [edit("a.txt"), edit("b.txt")]);
  write(root, "b.txt", "X");
  expect(apply(plan)).toMatchObject({
    ok: false, files: [{ path: "a.txt", status: "not_applied" }, { path: "b.txt", status: "rejected", error: "Stale edit plan: b.txt" }],
  });
  expect(read(root, "a.txt")).toBe("A");
  expect(read(root, "b.txt")).toBe("X");
});

test("checks a raw edit's source checksum even when its replacement is a no-op", () => {
  const root = fixture();
  const raw = edit("a.txt", 0, 1, "A");
  write(root, "a.txt", "A");
  const sha256 = createHash("sha256").update("A").digest("hex");
  const guarded = preview(root, [{ ...raw, replacement: "B", sha256 }], { format: false });
  expect(guarded.files[0].edits).toEqual([{ start: 0, end: 1, replacement: "B" }]);
  expect(preview(root, [{ ...raw, sha256 }]).files).toEqual([]);
  write(root, "a.txt", Buffer.from([0xff]));
  expect(() => preview(root, [{ ...raw, sha256 }])).toThrow("Stale edit input: a.txt");
});

test("rejects a target whose directory was replaced by an outside link after preview", () => {
  const root = fixture();
  const outside = fixture();
  mkdirSync(join(root, "src"));
  write(root, "src/a.txt", "A");
  write(outside, "a.txt", "A");
  const plan = preview(root, [edit("src/a.txt")]);
  renameSync(join(root, "src"), join(root, "moved"));
  linkDirectory(outside, join(root, "src"));
  expect(apply(plan)).toMatchObject({ ok: false, files: [{ status: "rejected" }] });
  expect(read(outside, "a.txt")).toBe("A");
  expect(read(root, "moved/a.txt")).toBe("A");
});

test("replaces the directory entry instead of changing a hard-linked outside inode", () => {
  const root = fixture();
  const outside = fixture();
  write(outside, "a.txt", "A");
  linkSync(join(outside, "a.txt"), join(root, "a.txt"));
  expect(apply(preview(root, [edit("a.txt")])).ok).toBe(true);
  expect(read(outside, "a.txt")).toBe("A");
  expect(read(root, "a.txt")).toBe("B");
});

test("validates edit ranges, match ceilings and text encoding before writes", () => {
  const root = fixture();
  write(root, "a.txt", "A😀Z");
  write(root, "b.txt", "A");
  write(root, "broken.txt", Buffer.from([0xc3, 0x28]));
  expect(() => preview(root, [edit("a.txt", 1, 2)])).toThrow("UTF-8 byte range");
  expect(() => preview(root, [edit("a.txt", 0, 5), edit("a.txt", 1, 5)])).toThrow("Overlapping edits");
  expect(() => preview(root, [edit("a.txt", 1, 1), edit("a.txt", 1, 1)])).toThrow("Overlapping edits");
  expect(() => preview(root, [edit("a.txt"), edit("b.txt")], { maxMatches: 1 })).toThrow("maxMatches");
  expect(() => preview(root, [edit("broken.txt")])).toThrow("Not a UTF-8 text file");
  const plan = preview(root, [edit("a.txt"), edit("b.txt")]);
  expect(() => apply(plan, { maxMatches: 1 })).toThrow("over-limit");
  const changedPlan = structuredClone(plan);
  changedPlan.files[0].edits[0].replacement = "changed after preview";
  expect(apply(changedPlan)).toMatchObject({ ok: false, files: [{ status: "rejected", error: "Edits do not reproduce the preview for a.txt" }, { status: "not_applied" }] });
  plan.files[0].count = 2;
  plan.files[0].edits.push({ start: 0, end: 5, replacement: "again" });
  plan.count = 3;
  expect(apply(plan)).toMatchObject({ ok: false, files: [{ status: "rejected", error: "Overlapping edits for a.txt" }, { status: "not_applied" }] });
  expect(read(root, "a.txt")).toBe("A😀Z");
  expect(read(root, "b.txt")).toBe("A");
});

test("supports a rewrite callback, counts unchanged matches and surfaces parser failures", () => {
  const root = fixture();
  write(root, "a.txt", "😀\r\n");
  write(root, "b.txt", "B\r\n");
  const rewrite = (source: string, relative: string) => relative === "a.txt"
    ? { text: source.replace("😀", "🙂"), diff: "provided diff", count: 2 }
    : { text: source, diff: "", count: 1 };
  expect(() => preview(root, rewrite, { maxMatches: 2 })).toThrow("maxMatches");
  expect(() => preview(root, (source: string, relative: string) => {
    if (relative === "b.txt") throw new Error("cannot parse b.txt");
    return rewrite(source, relative);
  })).toThrow("cannot parse b.txt");
  expect(read(root, "a.txt")).toBe("😀\r\n");
  const plan = preview(root, rewrite, { maxMatches: 3 });
  expect(plan.files).toMatchObject([{ path: "a.txt", diff: "provided diff", edits: [{ start: 0, end: 4, replacement: "🙂" }] }]);
  expect(apply(plan).ok).toBe(true);
  expect(read(root, "a.txt")).toBe("🙂\r\n");
  expect(read(root, "b.txt")).toBe("B\r\n");
});

test("keeps disjoint callback ranges and rejects edits that do not reproduce the returned text", () => {
  const root = fixture();
  const source = "😀 A\r\nuntouched\r\nB";
  write(root, "a.txt", source);
  const edits = [
    { start: 5, end: 6, replacement: "X" },
    { start: Buffer.byteLength(source) - 1, end: Buffer.byteLength(source), replacement: "Y" },
  ];
  const text = "😀 X\r\nuntouched\r\nY";
  expect(() => preview(root, () => ({ text, diff: "", edits: edits.slice(0, 1) }))).toThrow("do not reproduce text");
  expect(read(root, "a.txt")).toBe(source);
  const plan = preview(root, () => ({ text, diff: "two edits", edits: edits.toReversed() }));
  expect(plan.files[0].edits).toEqual(edits);
  expect(apply(plan).ok).toBe(true);
  expect(read(root, "a.txt")).toBe(text);
});

test("native previews and rejected edits never trigger post-processing", async () => {
  const root = fixture();
  write(root, "a.py", "x=1");
  const details = { applied: false, files: ["a.py"] };
  expect(await afterEdit(root, { toolName: "ast_edit", input: {}, details }, undefined, true)).toBeUndefined();
  expect(await afterEdit(root, { toolName: "resolve", input: {}, details: {
    action: "discard", sourceToolName: "ast_edit", sourceResultDetails: { ...details, applied: true },
  } }, undefined, true)).toBeUndefined();
  expect(read(root, "a.py")).toBe("x=1");
});

test("post-processing rejects out-of-scope paths and reports a missing server without undoing a write", async () => {
  const root = fixture();
  const outside = fixture();
  write(outside, "secret.py", "x=1");
  linkDirectory(outside, join(root, "external"));
  write(root, "notes.txt", "already applied");
  const result = await afterEdit(root, { toolName: "resolve", input: {}, details: {
    action: "apply", sourceToolName: "ast_edit", sourceResultDetails: { applied: true, files: ["external/secret.py", "notes.txt"] },
  } }, undefined, true);
  expect(result?.results[0].formatter).toContain("skipped");
  expect(result?.results[1].diagnostics).toContain("unavailable");
  expect(read(outside, "secret.py")).toBe("x=1");
  expect(read(root, "notes.txt")).toBe("already applied");
});

test("a stale Eval receipt never checks newer bytes or rewrites a file", async () => {
  const root = fixture(), receipts = fixture();
  write(root, "new.py", "x=1");
  const plan = preview(root, [edit("new.py", 2, 3, "2")], { format: false });
  const [file] = plan.files;
  const receipt = { path: join(plan.root, file.path), sha256: file.resultSha256, formatter: file.formatter };
  write(receipts, "py-1.json", JSON.stringify([receipt]));
  write(root, "new.py", "changed=2");
  const event = { toolName: "eval", input: { language: "py" } };
  const result = await afterEdit(root, event, receipts, true);
  expect(result?.results[0].diagnostics).toContain("file changed");
  expect(await afterEdit(root, event, receipts, true)).toBeUndefined();
  expect(read(root, "new.py")).toBe("changed=2");
});

test.skipIf(!Bun.which("ruff"))("Ruff formats in memory, preserves BOM and CRLF, and reports invalid configuration", () => {
  const root = fixture();
  const source = "\uFEFFx=1\r\n";
  write(root, "a.py", source);
  const plan = preview(root, [edit("a.py", 5, 6, "2")]);
  expect(plan.files[0].diff).toContain("\uFEFFx = 2\r\n");
  expect(plan.files[0].formatter).toBe("ruff: formatted");
  expect(read(root, "a.py")).toBe(source);
  write(root, "ruff.toml", "invalid = [");
  const invalid = preview(root, [edit("a.py", 5, 6, "3")]);
  expect(invalid.files[0].formatter).toContain("ruff: failed");
  expect(invalid.files[0].diff).toContain("\uFEFFx=3\r\n");
  expect(read(root, "a.py")).toBe(source);
});

test("uses the configured formatter without falling back or resolving commands outside the allowlist", () => {
  const root = fixture();
  write(root, "a.py", "x=1");
  const result = Bun.spawnSync([process.execPath, "-e", `
import { preview } from ${JSON.stringify(workspaceModule)};
const edit = { path: "a.py", start: 2, end: 3, replacement: "2" };
const format = () => preview(".", [edit]).files[0].formatter;
const configure = formatter => JSON.stringify([{ name: "python", extensions: ["py"], formatter }]);
const statuses = [format()];
process.env.PI_OMP_PM_LANGUAGES = configure("biome");
statuses.push(format());
for (const formatter of [undefined, "ruff --version", "toString", "./ruff"]) {
  process.env.OMP_PM_LANGUAGES = configure(formatter);
  statuses.push(format());
}
process.env.OMP_PM_LANGUAGES = configure("gofmt");
statuses.push(format());
console.log(JSON.stringify(statuses));
`], {
    cwd: root,
    // Inheriting Windows "Path" alongside "PATH" can expose host formatters.
    env: { BUN_BE_BUN: "1", PATH: root },
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual([
    "ruff: unavailable", "biome: unavailable", "unsupported", "unsupported", "unsupported", "unsupported", "gofmt: unavailable",
  ]);
  expect(read(root, "a.py")).toBe("x=1");
});

test("fails closed when a source parser or file format is unavailable", () => {
  const root = fixture();
  write(root, "a.ts", "const n = 1;");
  write(root, "b.unregistered", "A");
  const result = Bun.spawnSync([process.execPath, "-e", `
import { apply, preview } from ${JSON.stringify(workspaceModule)};
const result = apply(preview(".", [
  {path: "a.ts", start: 10, end: 11, replacement: "2"},
  {path: "b.unregistered", start: 0, end: 1, replacement: "B"},
]));
console.log(JSON.stringify(result));
`], {
    cwd: root,
    env: { ...process.env, BUN_BE_BUN: "1", OMP_PM_MODULES: join(root, "no-parser"), OMP_PM_LANGUAGES: "", PI_OMP_PM_LANGUAGES: "" },
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({
    ok: false, files: [
      { status: "rejected", error: expect.stringContaining("pm ast install typescript") },
      { status: "rejected", error: "No parser or plain-text format recognized for b.unregistered" },
    ],
  });
  expect(read(root, "a.ts")).toBe("const n = 1;");
  expect(read(root, "b.unregistered")).toBe("A");
});

test.skipIf(process.env.OMP_WORKSPACE_TEST_AST !== "1")("rechecks original and edited source with the TypeScript parser before any write", () => {
  const root = fixture();
  const original = '// 😀\r\nfetch("a");\r\n// untouched\r\nfetch("b");\r\n';
  const invalid = "const x = ;";
  write(root, "a.txt", "A");
  write(root, "b.ts", original);
  write(root, "c.ts", invalid);
  const malformedOutput = preview(root, [edit("a.txt"), edit("b.ts", 0, Buffer.byteLength(original), invalid)]);
  expect(apply(malformedOutput)).toMatchObject({
    ok: false, files: [{ path: "a.txt", status: "not_applied" }, { status: "rejected", error: "Edited source has syntax errors: b.ts" }],
  });
  const malformedInput = preview(root, [edit("a.txt"), edit("c.ts", 0, invalid.length, "const x = 1;")]);
  expect(apply(malformedInput)).toMatchObject({
    ok: false, files: [{ path: "a.txt", status: "not_applied" }, { status: "rejected", error: "Original source has syntax errors: c.ts" }],
  });
  expect(read(root, "a.txt")).toBe("A");
  expect(read(root, "b.ts")).toBe(original);
  expect(read(root, "c.ts")).toBe(invalid);

  const plan = preview(root, (source: string) => parse(source, "typescript").rewrite("fetch($URL)", "request($URL)"), {
    include: (name: string) => name === "b.ts",
    format: false,
  });
  expect(plan.files[0].edits).toEqual([
    { start: 9, end: 19, replacement: 'request("a")' },
    { start: 36, end: 46, replacement: 'request("b")' },
  ]);
  expect(apply(plan).ok).toBe(true);
  expect(read(root, "b.ts")).toBe(original.replaceAll("fetch", "request"));
});

test.skipIf(process.env.OMP_WORKSPACE_TEST_AST !== "1")("Python can apply exact rewrites in two dynamic languages via its Bun backend", () => {
  const root = fixture();
  const modules = join(fixture(), "node_modules");
  mkdirSync(modules);
  cpSync(join(process.env.OMP_PM_MODULES!, "@ast-grep"), join(modules, "@ast-grep"), { recursive: true, dereference: true });
  write(root, "a.rs", "fn main() { foo(); }\n");
  write(root, "b.go", "package main\nfunc main() { foo() }\n");
  const result = Bun.spawnSync([python, "-S", "-B", "-X", "utf8", "-c", `
from pathlib import Path
from omp_ast import detect, ensure, parse
from omp_workspace import apply, preview

assert ensure('rust') == 'rust'
assert ensure('go') == 'go'
plan = preview('.', lambda source, relative: parse(source, detect(relative)).rewrite('foo()', 'bar()'), format=False)
assert [file['edits'] for file in plan['files']] == [
    [dict(start=12, end=17, replacement='bar()')],
    [dict(start=27, end=32, replacement='bar()')],
]
result = apply(plan)
assert result['ok'], result
invalid = preview('.', [dict(path='a.rs', start=0, end=2, replacement='???')])
rejected = apply(invalid)
assert rejected['files'][0]['error'] == 'Edited source has syntax errors: a.rs', rejected
`], {
    cwd: root,
    env: { ...process.env, PYTHONPATH: runtime, OMP_PM_BUN: process.execPath, OMP_PM_MODULES: modules },
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(read(root, "a.rs")).toBe("fn main() { bar(); }\n");
  expect(read(root, "b.go")).toBe("package main\nfunc main() { bar() }\n");
});

test("Python uses the PM Bun without PATH and relays exact edits and stale-plan results", () => {
  const root = fixture();
  const source = "😀".repeat(20000) + "A\r\n";
  write(root, "a.txt", source);
  write(root, "ignore.txt", "unrelated");
  const result = Bun.spawnSync([python, "-B", "-X", "utf8", "-c", `
import os
from pathlib import Path
from types import SimpleNamespace
from omp_workspace import scan, preview, apply

os.environ['PATH'] = str(Path.cwd())
include = lambda path: path == 'a.txt'
assert scan('.', include=include) == ['a.txt']
os.environ['OMP_PM_BUN'] = os.environ.pop('PI_OMP_PM_BUN')

def rewrite(source, path):
    assert path == 'a.txt'
    assert source.endswith('A\\r\\n')
    return SimpleNamespace(text=source[:-3] + 'B\\r\\n', diff='change A to B',
                           edits=[dict(start=80000, end=80001, replacement='B')])

plan = preview('.', rewrite, include=include, max_matches=1)
assert Path('a.txt').read_bytes().endswith(b'A\\r\\n')
assert plan['files'][0]['edits'] == [dict(start=80000, end=80001, replacement='B')]
assert apply(plan)['ok']
assert apply(plan)['files'][0]['status'] == 'rejected'
raw = preview('.', [dict(path='a.txt', start=80000, end=80001, replacement='C')])
assert apply(raw)['ok']
`], { cwd: root, env: { ...process.env, PYTHONPATH: runtime, OMP_PM_BUN: "", PI_OMP_PM_BUN: process.execPath } });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(read(root, "a.txt")).toBe(source.slice(0, -3) + "C\r\n");
  expect(read(root, "ignore.txt")).toBe("unrelated");
});

test("does not publish any replacement if a later file cannot be staged", () => {
  const root = fixture();
  mkdirSync(join(root, "later"));
  write(root, "a.txt", "A");
  write(root, "later/b.txt", "A");
  const plan = preview(root, [edit("a.txt"), edit("later/b.txt")]);
  const open = fs.openSync;
  const spy = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (flags === "wx" && String(path).startsWith(join(plan.root, "later"))) throw new Error("staging blocked");
    return open(path, flags, mode);
  });
  try {
    expect(apply(plan)).toEqual({
      ok: false,
      files: [
        { path: "a.txt", status: "not_applied" },
        { path: "later/b.txt", status: "failed", error: "staging blocked" },
      ],
    });
  } finally {
    spy.mockRestore();
  }
  expect(read(root, "a.txt")).toBe("A");
  expect(read(root, "later/b.txt")).toBe("A");
  expect(readdirSync(root).sort()).toEqual(["a.txt", "later"]);
  expect(readdirSync(join(root, "later"))).toEqual(["b.txt"]);
});

test.each(["restored", "intervening edit", "restore failure"] as const)(
  "recovers earlier paths in reverse order after a later replacement fails: %s",
  (scenario) => {
    const root = fixture();
    const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
    for (const path of names) write(root, path, "A");
    const fullA = join(root, "a.txt");
    if (process.platform !== "win32") chmodSync(fullA, 0o640);
    const mode = statSync(fullA).mode;
    const plan = preview(root, names.map(path => edit(path)));
    const rename = fs.renameSync;
    const attempts: string[] = [];
    let failed = false;
    const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
      const name = basename(String(target));
      attempts.push(name);
      if (name === "c.txt") {
        failed = true;
        if (scenario === "intervening edit") write(root, "b.txt", "external edit");
        throw new Error("replacement blocked");
      }
      if (failed && name === "b.txt" && scenario === "restore failure") throw new Error("restore blocked");
      rename(source, target);
    });
    try {
      const result = apply(plan);
      const b = scenario === "intervening edit" ? { status: "rollback_conflict", error: "File changed after apply: b.txt" }
        : scenario === "restore failure" ? { status: "rollback_failed", error: "restore blocked" } : { status: "rolled_back" };
      const recovery = scenario !== "restored" ? { recoveryPath: expect.any(String) } : {};
      expect(result).toEqual({
        ok: false,
        files: [
          { path: "a.txt", status: "rolled_back" }, { path: "b.txt", ...b, ...recovery },
          { path: "c.txt", status: "failed", error: "replacement blocked" }, { path: "d.txt", status: "not_applied" },
        ],
      });
      if (scenario !== "restored") {
        const backup = result.files[1].recoveryPath;
        expect(readFileSync(backup, "utf8")).toBe("A");
        rmSync(backup);
      }
    } finally {
      spy.mockRestore();
    }
    const restores = scenario === "intervening edit" ? ["a.txt"] : ["b.txt", "a.txt"];
    expect(attempts).toEqual(["a.txt", "b.txt", "c.txt", ...restores]);
    const bText = scenario === "intervening edit" ? "external edit" : scenario === "restore failure" ? "B" : "A";
    expect(names.map(path => read(root, path))).toEqual(["A", bText, "A", "A"]);
    expect(statSync(fullA).mode).toBe(mode);
    expect(readdirSync(root).sort()).toEqual(names);
  },
);

test.skipIf(process.env.OMP_WORKSPACE_TEST_AST !== "1")("only notifies LSP of committed edits when requested", () => {
  const root = fixture(), receipts = fixture();
  write(root, "a.ts", "const x = 1;");
  write(root, "b.txt", "A");
  const plan = preview(root, [edit("a.ts", 10, 11, "2"), edit("b.txt")], { format: false });
  const rename = fs.renameSync;
  const previous = process.env.PI_OMP_PM_AST_RECEIPTS;
  process.env.PI_OMP_PM_AST_RECEIPTS = receipts;
  try {
    const spy = spyOn(fs, "renameSync").mockImplementation((source, target) => {
      if (basename(String(target)) === "b.txt") throw new Error("replacement blocked");
      rename(source, target);
    });
    try {
      expect(apply(plan)).toMatchObject({ ok: false, files: [{ status: "rolled_back" }, { status: "failed" }] });
      expect(readdirSync(receipts)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(apply(plan, { notify: false }).ok).toBe(true);
    expect(readdirSync(receipts)).toEqual([]);
    const next = preview(root, [edit("a.ts", 10, 11, "3")], { format: false });
    expect(apply(next).ok).toBe(true);
    const [receipt] = readdirSync(receipts);
    expect(receipt).toEndWith(".json");
    expect(JSON.parse(read(receipts, receipt))).toMatchObject([{
      path: join(next.root, "a.ts"), sha256: next.files[0].resultSha256, formatter: "disabled",
    }]);
  } finally {
    if (previous === undefined) delete process.env.PI_OMP_PM_AST_RECEIPTS;
    else process.env.PI_OMP_PM_AST_RECEIPTS = previous;
  }
});

test.skipIf(process.platform !== "win32")("Python receives a rolled-back result when Windows blocks a rename", () => {
  const root = fixture();
  for (const path of ["a.txt", "b.txt", "c.txt"]) write(root, path, "A");
  const result = Bun.spawnSync([python, "-B", "-X", "utf8", "-c", `
from pathlib import Path
from omp_workspace import preview, apply

plan = preview('.', [
    dict(path=name, start=0, end=1, replacement='B')
    for name in ('a.txt', 'b.txt', 'c.txt')
])
with Path('b.txt').open('rb'):
    result = apply(plan)
assert not result['ok'], result
assert [file['status'] for file in result['files']] == ['rolled_back', 'failed', 'not_applied'], result
assert not list(Path('.').glob('.omp-edit-*'))
`], { cwd: root, env: { ...process.env, PYTHONPATH: runtime, OMP_PM_BUN: process.execPath } });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(read(root, "a.txt")).toBe("A");
  expect(read(root, "b.txt")).toBe("A");
  expect(read(root, "c.txt")).toBe("A");
});
