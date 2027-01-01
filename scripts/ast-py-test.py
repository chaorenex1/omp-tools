"""Run with a wheel-only ast-grep-py environment, or with -S and PM Bun dependencies."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runtime"))

import omp_ast as ast


class AstTests(unittest.TestCase):
    def test_python_captures_only_calls_and_reports_byte_ranges(self):
        source = ("note = '中文😀'; print(\r\n    foo(变量)\r\n)\r\n"
                  "# print(fake)\r\nignored = 'print(fake)'\r\n")
        tree = ast.parse(source, "PY")
        matches = tree.find_all("print($X)")
        self.assertEqual([n.kind() for n in matches], ["call"])
        call = matches[0]
        capture = call.get_match("X")
        self.assertEqual(capture.text(), "foo(变量)")
        self.assertEqual([child.kind() for child in call.children()], ["identifier", "argument_list"])
        self.assertEqual(capture.parent().kind(), "argument_list")
        self.assertEqual(tree.range(call), ast.Range(ast.Position(21, 0, 21), ast.Position(47, 2, 1)))
        self.assertEqual(tree.range(capture), ast.Range(ast.Position(33, 1, 4), ast.Position(44, 1, 15)))
        self.assertEqual(call.range().start.index, 14)
        result = tree.rewrite("print($X)", "log($X)")
        self.assertEqual(result.text, source.replace("print(\r\n    foo(变量)\r\n)", "log(foo(变量))"))
        self.assertEqual(result.count, 1)
        self.assertEqual(result.edits, [{"start": 21, "end": 47, "replacement": "log(foo(变量))"}])
        self.assertIn("+note = '中文😀'; log(foo(变量))\r\n", result.diff)
        self.assertFalse(ast.parse(result.text, "python").has_errors())
        self.assertEqual(tree.rewrite("print($X)", "log($X)"), result)
        self.assertEqual(call.text(), "print(\r\n    foo(变量)\r\n)")

    def test_typescript_file_ignores_comments_and_preserves_disk(self):
        source = ('const icon = "🐍";\r\nfetch(\r\n  url("中文"),\r\n  { method: nested("GET") }\r\n);\r\n'
                  '// fetch(url("decoy"), {});\r\nconst fake = "fetch(url, opts)";\r\n')
        with tempfile.TemporaryDirectory() as directory:
            filename = Path(directory, "script.unknown")
            original = source.encode("utf-8")
            filename.write_bytes(original)
            self.assertIsNone(ast.detect(filename))
            with self.assertRaisesRegex(ValueError, "specify a language"):
                ast.parse_file(filename)
            tree = ast.parse_file(filename, "ts")
            match = tree.find("fetch($URL, $OPTS)")
            self.assertEqual(match.get_match("URL").text(), 'url("中文")')
            self.assertEqual(match.get_match("OPTS").text(), '{ method: nested("GET") }')
            result = tree.rewrite("fetch($URL, $OPTS)", "request($URL, $OPTS)")
            self.assertIn('request(url("中文"), { method: nested("GET") });\r\n', result.text)
            self.assertIn('// fetch(url("decoy"), {});', result.text)
            self.assertEqual(result.count, 1)
            self.assertEqual(filename.read_bytes(), original)
            self.assertIsNotNone(ast.parse(result.text, "ts").find("request($URL, $OPTS)"))

    def test_variadic_replacement_preserves_source_spelling(self):
        source = "print(\r\n    foo(1),  变量,\r\n)\r\nprint()"
        tree = ast.parse(source, "py")
        outer = tree.find("print($$$ARGS)")
        self.assertEqual([arg.text() for arg in outer.get_multiple_matches("ARGS")],
                         ["foo(1)", ",", "变量", ","])
        result = tree.rewrite("print($$$ARGS)", "record($$$ARGS)")
        self.assertEqual(result.text, "record(foo(1),  变量,)\r\nrecord()")
        self.assertEqual(result.count, 2)
        self.assertIn("+record()\n\\ No newline at end of file\n", result.diff)
        self.assertIsNone(tree.find("record($$$ARGS)"))
        missing = tree.rewrite("record($$$ARGS)", "print($$$ARGS)")
        identical = ast.parse("print(1)", "py").rewrite("print($X)", "print($X)")
        self.assertEqual((missing.text, missing.diff, missing.count, missing.edits), (source, "", 0, []))
        self.assertEqual((identical.text, identical.diff, identical.count, identical.edits), ("print(1)", "", 0, []))

    def test_separated_matches_return_separate_edits_in_original_bytes(self):
        source = 'print(1)\r\n# keep 中文😀\r\nprint(2)\r\n'
        result = ast.parse(source, "py").rewrite("print($X)", "record($X)")
        self.assertEqual(result.count, 2)
        self.assertEqual(result.edits, [
            {"start": 0, "end": 8, "replacement": "record(1)"},
            {"start": 29, "end": 37, "replacement": "record(2)"},
        ])
        self.assertEqual(result.text, 'record(1)\r\n# keep 中文😀\r\nrecord(2)\r\n')

    def test_nested_overlapping_edits_are_rejected(self):
        tree = ast.parse("print(print(1))", "py")
        with self.assertRaisesRegex(ValueError, "overlapping AST matches"):
            tree.rewrite("print($X)", "log($X)")

    def test_syntax_errors_are_inspectable_but_not_rewritten(self):
        self.assertFalse(ast.parse("", "python").has_errors())
        for source, language in [("print(", "py"), ("const x: = 3;", "ts"), ("def bad(:\n pass", "py")]:
            with self.subTest(language=language, source=source):
                tree = ast.parse(source, language)
                self.assertTrue(tree.has_errors())
                with self.assertRaisesRegex(SyntaxError, "source has syntax errors"):
                    tree.rewrite("print($X)", "log($X)")
        valid = ast.parse("print(1)", "py")
        with self.assertRaisesRegex(SyntaxError, "replacement produces syntax errors"):
            valid.rewrite("print($X)", "print($X")

    def test_pm_catalog_controls_language_and_file_extensions(self):
        manifest = [{"name": "python", "extensions": [".example"], "js": False,
                     "python": True, "packages": ["@ast-grep/lang-python"]}]
        with patch.dict(os.environ, {"OMP_PM_LANGUAGES": "", "PI_OMP_PM_LANGUAGES": json.dumps(manifest)}):
            self.assertEqual(ast.languages(), ("python",))
            self.assertEqual(ast.detect("example.EXAMPLE"), "python")
            self.assertIsNone(ast.detect("example.ts"))
            self.assertEqual(ast.parse("print(4)", "example").find("print($X)").get_match("X").text(), "4")

    def test_supported_grammars_and_aliases(self):
        for source, language, pattern in [
            ("let value = foo(1)", "js", "foo($X)"),
            ("const value = <div />", "jsx", "<div />"),
            ("const value: ReactNode = <div />", "tsx", "<div />"),
        ]:
            with self.subTest(language=language):
                tree = ast.parse(source, language)
                self.assertFalse(tree.has_errors())
                self.assertIsNotNone(tree.find(pattern))
        self.assertEqual(ast.detect("settings.MTS"), "typescript")
        self.assertEqual(ast.detect("settings.pyi"), "python")
        with self.assertRaisesRegex(ValueError, "Unsupported AST language"):
            ast.ensure("no-such-language")

    def test_ensuring_rust_and_go_keeps_existing_nodes_usable(self):
        self.assertEqual(ast.ensure("rs"), "rust")
        rust = ast.parse("fn main() { twice(4); }", "rust")
        saved = rust.find("twice($X)")
        self.assertEqual(saved.get_match("X").text(), "4")
        self.assertEqual(ast.ensure("go"), "go")
        go = ast.parse("package main\nfunc main() { twice(7) }\n", "go")
        self.assertEqual(go.find("twice($X)").get_match("X").text(), "7")
        self.assertEqual(ast.ensure("rust"), "rust")
        self.assertEqual(saved.get_match("X").text(), "4")
        self.assertIn("thrice(4)", rust.rewrite("twice($X)", "thrice($X)").text)
        if sys.flags.no_site:
            with tempfile.TemporaryDirectory() as directory:
                with patch.dict(os.environ, {"OMP_PM_BUN": str(Path(directory, "missing-bun"))}):
                    with self.assertRaises(ast.BackendUnavailable):
                        ast.parse("package main\n", "go")
            self.assertEqual(saved.children()[0].text(), "twice")
            self.assertEqual(ast.parse("print(8)", "py").find("print($X)").get_match("X").text(), "8")


if __name__ == "__main__":
    unittest.main(verbosity=2)
