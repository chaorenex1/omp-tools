import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { previewMatches, previewRule, search } from "../runtime/omp-ast/rules.js";

const astTest = test.skipIf(!process.env.OMP_PM_MODULES && !process.env.PI_OMP_PM_MODULES);
const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omp-rules-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const write = (root: string, name: string, text: string) => writeFileSync(join(root, name), text);
const read = (root: string, name: string) => readFileSync(join(root, name), "utf8");
const requestRule = {
  language: "TS",
  pattern: "$FN($$$ARGS)",
  where: { FN: { kind: "identifier", regex: "^request$" } },
  replacement: "nextRequest($$$ARGS)",
};
const bytes = (source: string, text: string, from = 0) => {
  const index = source.indexOf(text, from);
  const start = Buffer.byteLength(source.slice(0, index));
  return { start, end: start + Buffer.byteLength(text), text };
};

astTest("searches workspace syntax and reports capture, context, and trivia-preserving UTF-8 spans", () => {
  const root = fixture();
  const source = '\uFEFF// request(wrap("ignored"));\r\n' +
    'const text = "request(wrap(0))";\r\n' +
    'function allowed() { request(wrap("😀é"), /* keep */ 2); request(3); }\r\n' +
    'function denied() { request(wrap(4)); }\r\nrequest(wrap(5));\r\n';
  write(root, "a.ts", source);
  write(root, "b.ts", "function other() { request(wrap(6)); }");
  write(root, "a.js", source);
  mkdirSync(join(root, "node_modules"));
  write(root, "node_modules/dependency.ts", source);
  const rule = {
    ...requestRule,
    inside: "function $OWNER($$$PARAMS) { $$$BODY }",
    notInside: "function denied($$$PARAMS) { $$$BODY }",
    has: "wrap($ARG)",
  };
  const options = { include: (path: string) => path !== "b.ts", maxFiles: 1, format: false };
  const args = 'wrap("😀é"), /* keep */ 2';
  const call = `request(${args})`;
  const callIndex = source.indexOf(call);
  const [match, ...rest] = search(root, rule, options);
  expect(rest).toEqual([]);
  expect(match).toMatchObject({
    path: "a.ts", language: "typescript", kind: "call_expression", ...bytes(source, call),
    captures: { FN: bytes(source, "request", callIndex), OWNER: bytes(source, "allowed"), ARG: bytes(source, '"😀é"') },
    multiCaptures: { ARGS: bytes(source, args) },
  });
  const plan = previewRule(root, rule, options);
  expect(plan.files[0].edits).toEqual([{ start: match.start, end: match.end, replacement: `nextRequest(${args})` }]);
  expect(read(root, "a.ts")).toBe(source);
  expect(() => search(root, rule, { maxFiles: 1 })).toThrow("maxFiles");
});

astTest("combines predicates, requires bound where captures, and supports contextual selectors", () => {
  const root = fixture();
  write(root, "items.ts", 'request(1); if (flag) { request(2); } request("3"); notify(1);\nconst data = { age: 42 };');
  const matches = search(root, {
    language: "typescript",
    all: [{ kind: "call_expression" }, { any: ["request($ARG)", "notify(1)"] }],
    not: { inside: { kind: "if_statement" } },
    where: { ARG: { kind: "number" } },
  });
  expect(matches.map(match => match.text)).toEqual(["request(1)"]);
  const [entry] = search(root, {
    language: "typescript",
    pattern: { context: "({ $KEY: $VALUE })", selector: "pair" },
  });
  expect(entry.captures.KEY.text).toBe("age");
  expect(entry.captures.VALUE.text).toBe("42");
});

astTest("plans only serialized filtered hits and checks the whole snapshot, including no-op edits", () => {
  const root = fixture();
  const source = 'request();\nrequest("😀");\n// version 1\n';
  write(root, "a.ts", source);
  write(root, "b.ts", "request(0);");
  const matches = search(root, requestRule);
  expect(() => search(root, requestRule, { maxMatches: 2 })).toThrow("maxMatches");
  write(root, "b.ts", "request(1);");
  const [selected] = JSON.parse(JSON.stringify(matches.filter(match => match.path === "a.ts" && match.text === "request()")));
  const plan = previewMatches(root, requestRule, [selected], { format: false });
  expect(plan.files.map(file => file.path)).toEqual(["a.ts"]);
  expect(plan.files[0].edits).toEqual([{ start: 0, end: 9, replacement: "nextRequest()" }]);
  expect(() => previewMatches(root, requestRule, [selected], { include: () => false })).toThrow("include");
  expect(read(root, "a.ts")).toBe(source);
  write(root, "a.ts", source.replace("version 1", "version 2"));
  expect(() => previewMatches(root, requestRule, [selected])).toThrow("Stale edit input: a.ts");
  expect(() => previewMatches(root, { ...requestRule, replacement: "request($$$ARGS)" }, [selected])).toThrow("Stale edit input: a.ts");
});

astTest("rejects overlap and invalid edit offsets without writing", () => {
  const root = fixture();
  const source = 'request(request("😀"));\n';
  write(root, "a.ts", source);
  const hits = search(root, requestRule);
  expect(hits.map(hit => hit.text)).toEqual(['request(request("😀"))', 'request("😀")']);
  expect(() => previewRule(root, requestRule, { format: false })).toThrow("Overlapping edits");
  const [outer] = hits;
  const start = bytes(source, "😀").start + 1;
  expect(() => previewMatches(root, requestRule, [{ ...outer, start }], { format: false })).toThrow("Invalid UTF-8 byte range");
  expect(read(root, "a.ts")).toBe(source);
});

astTest("does not return comments from broad or direct kind rules", () => {
  const root = fixture();
  write(root, "a.ts", "// request(0)\n/* request(1) */\nrequest(2);");
  expect(search(root, { language: "ts", regex: "request", kind: "comment" })).toEqual([]);
  expect(search(root, requestRule).map(match => match.text)).toEqual(["request(2)"]);
});

astTest("Python provides the same JSON search and read-only planning", () => {
  const root = fixture();
  const source = 'request("é😀");\n';
  write(root, "keep.ts", source);
  write(root, "drop.ts", source);
  const python = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  const runtime = fileURLToPath(new URL("../runtime", import.meta.url));
  const result = Bun.spawnSync([python, "-c", `
import json
import sys
from omp_rules import preview_matches, preview_rule, search
root, rule = sys.argv[1], json.loads(sys.argv[2])
hits = search(root, rule, include=lambda p: p == 'keep.ts', max_files=1)
assert len(hits) == 1 and hits[0]['path'] == 'keep.ts'
assert preview_matches(root, rule, hits, format=False) == preview_rule(root, rule, include=lambda p: p == 'keep.ts', format=False)
print(json.dumps(hits))
`, root, JSON.stringify(requestRule)], {
    env: { ...process.env, OMP_PM_BUN: process.execPath, PYTHONPATH: runtime, PYTHONDONTWRITEBYTECODE: "1" },
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual(search(root, requestRule, { include: path => path === "keep.ts" }));
  expect(read(root, "keep.ts")).toBe(source);
});
