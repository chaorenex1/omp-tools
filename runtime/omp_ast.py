"""Structural search and in-memory edits using ast-grep's native syntax trees."""

from __future__ import annotations

import difflib
import json
import os
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from functools import lru_cache
from io import StringIO
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ast_grep_py import SgNode

try:
    from ast_grep_py import SgRoot
except ImportError:
    SgRoot = None


_SUFFIXES = {
    "py": "python", "pyi": "python", "ts": "typescript", "mts": "typescript",
    "cts": "typescript", "tsx": "tsx", "js": "javascript", "mjs": "javascript",
    "cjs": "javascript", "jsx": "jsx", "rs": "rust", "go": "go",
}
_SAMPLES = {
    "python": "pass\n", "typescript": "let x: number;", "tsx": "<X />;",
    "javascript": "let x;", "jsx": "<X />;", "rust": "fn main() {}", "go": "package main\n",
}
_CAPTURE = re.compile(r"(?<!\$)(\${1,3})([A-Z_][A-Z0-9_]*)")
_TEMPLATE = re.compile(r"(?<!\$)(\${3}|\$)([A-Z_][A-Z0-9_]*)")
_BRIDGE = Path(__file__).resolve().with_name("ast-bridge.js")
_modules: dict[str, str] = {}


class BackendUnavailable(RuntimeError):
    """An AST backend or a precompiled grammar could not be loaded."""

    def __init__(self, message: str, code: str = "LANGUAGE_UNAVAILABLE"):
        super().__init__(message)
        self.code = code


@lru_cache(maxsize=1)
def _catalog(raw: str | None) -> tuple[tuple[str, ...], dict[str, str]]:
    if not raw:
        return tuple(_SAMPLES), _SUFFIXES
    entries = json.loads(raw)
    return (
        tuple(entry["name"] for entry in entries),
        {ext.lstrip(".").lower(): entry["name"] for entry in entries for ext in entry["extensions"]},
    )


def _language_catalog() -> tuple[tuple[str, ...], dict[str, str]]:
    return _catalog(os.getenv("OMP_PM_LANGUAGES") or os.getenv("PI_OMP_PM_LANGUAGES"))


def languages() -> tuple[str, ...]:
    """Return recognized language IDs, not a claim that their backends are installed."""
    return _language_catalog()[0]


def detect(filename: str | os.PathLike[str]) -> str | None:
    return _language_catalog()[1].get(Path(filename).suffix[1:].lower())


def _canonical(language: str) -> str:
    names, aliases = _language_catalog()
    name = language.lower()
    if name in names:
        return name
    if name in aliases:
        return aliases[name]
    raise ValueError(f"Unsupported AST language: {language!r}; choose from {', '.join(names)}")


def _pm_env() -> dict[str, str]:
    env = os.environ.copy()
    for key, value in os.environ.items():
        if key.startswith("PI_OMP_PM_") and value and not env.get(key[3:]):
            env[key[3:]] = value
    env["BUN_BE_BUN"] = "1"
    return env


def ensure(language: str) -> str:
    """Return the canonical language ID after verifying its parser in this session."""
    language = _canonical(language)
    sample = _SAMPLES.get(language, "")
    modules = None
    try:
        tree = _parse(sample, language, None)
    except BackendUnavailable as missing:
        if missing.code != "LANGUAGE_NOT_INSTALLED":
            raise
        env = _pm_env()
        if env.get("OMP_PM_CLI") and (bun := env.get("OMP_PM_BUN") or shutil.which("bun")):
            cmd = [bun, env["OMP_PM_CLI"]]
        elif pm := shutil.which("pm"):
            cmd = [pm]
        else:
            raise
        try:
            result = subprocess.run(
                [*cmd, "ast", "install", language], env=env, capture_output=True,
                text=True, encoding="utf-8",
            )
        except OSError as exc:
            raise BackendUnavailable(f"Could not run PM: {exc}", "AST_INSTALL_FAILED") from exc
        if result.returncode:
            message = result.stderr.strip() or result.stdout.strip() or f"PM exited with code {result.returncode}"
            raise BackendUnavailable(message, "AST_INSTALL_FAILED") from missing
        modules = json.loads(result.stdout)["modules"]
        tree = _parse_bridge(sample, language, None, modules)
    if tree.has_errors():
        raise BackendUnavailable(f"The {language} grammar did not parse its probe")
    if modules is not None:
        _modules[language] = modules
    return language


@dataclass(frozen=True, slots=True)
class Position:
    """Zero-based UTF-8 byte offset, line and UTF-8 byte column."""

    byte: int
    line: int
    column: int


@dataclass(frozen=True, slots=True)
class Range:
    """Half-open range from start (inclusive) to end (exclusive)."""

    start: Position
    end: Position


@dataclass(frozen=True, slots=True)
class Rewrite:
    """A preview and its individual edits in original-source UTF-8 byte offsets."""

    text: str
    diff: str
    edits: list[dict[str, int | str]]

    @property
    def count(self) -> int:
        return len(self.edits)


def diff(before: str, after: str, filename: str = "source") -> str:
    lines = difflib.unified_diff(StringIO(before).readlines(), StringIO(after).readlines(),
                                 fromfile=f"a/{filename}", tofile=f"b/{filename}")
    return "".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
                   for line in lines)


@dataclass(frozen=True, slots=True)
class Tree:
    source: str
    language: str
    filename: str | None
    _node: SgNode | _RemoteNode = field(repr=False)
    _errors: bool = field(repr=False)

    def root(self) -> SgNode | _RemoteNode:
        """Return the native node when available, otherwise a Bun-backed node."""
        return self._node

    def has_errors(self) -> bool:
        return self._errors

    def find(self, pattern: str) -> SgNode | _RemoteNode | None:
        return self._node.find(pattern=pattern)

    def find_all(self, pattern: str) -> list[SgNode] | list[_RemoteNode]:
        return self._node.find_all(pattern=pattern)

    def range(self, node: SgNode | _RemoteNode) -> Range:
        """Normalize a node from this tree to UTF-8 bytes, including its columns."""
        if isinstance(node, _RemoteNode):
            return node._byte_range()
        span = node.range()

        def position(p) -> Position:
            if self.source.isascii():
                return Position(p.index, p.line, p.column)
            prefix = self.source[:p.index].encode("utf-8")
            return Position(len(prefix), p.line, len(prefix) - prefix.rfind(b"\n") - 1)

        return Range(position(span.start), position(span.end))

    def rewrite(self, pattern: str, replacement: str) -> Rewrite:
        """Preview a replacement of non-overlapping AST matches without changing the source."""
        if self._errors:
            raise SyntaxError(f"Cannot rewrite {self.filename or self.language}: source has syntax errors")
        matches = self.find_all(pattern)
        if not matches:
            return Rewrite(self.source, "", [])

        source = memoryview(self.source.encode("utf-8"))
        edits = []
        parts = []
        char_end = byte_end = output_end = 0
        ascii_source = self.source.isascii()
        for node in matches:
            if isinstance(node, _RemoteNode):
                span = node._byte_range()
                start, end = span.start.byte, span.end.byte
                if start < byte_end:
                    raise ValueError("Cannot rewrite overlapping AST matches")
            else:
                span = node.range()
                first, last = span.start.index, span.end.index
                if first < char_end:
                    raise ValueError("Cannot rewrite overlapping AST matches")
                if ascii_source:
                    start, end = first, last
                else:
                    start = byte_end + len(self.source[char_end:first].encode("utf-8"))
                    end = start + len(self.source[first:last].encode("utf-8"))
                char_end = last
            byte_end = end
            replacement_text = _replacement(self.source, node, replacement)
            inserted = replacement_text.encode("utf-8")
            if source[start:end] == inserted:
                continue
            edits.append({"start": start, "end": end, "replacement": replacement_text})
            parts.extend((source[output_end:start], inserted))
            output_end = end
        if not edits:
            return Rewrite(self.source, "", edits)
        parts.append(source[output_end:])
        text = b"".join(parts).decode("utf-8")
        if isinstance(self._node, _RemoteNode):
            invalid = self._node._bridge.request("errors", source=text)
        else:
            invalid = _has_errors(SgRoot(text, self.language).root())
        if invalid:
            raise SyntaxError(f"Cannot rewrite {self.filename or self.language}: replacement produces syntax errors")
        return Rewrite(text, diff(self.source, text, self.filename or "source"), edits)


def _replacement(source: str, node, template: str) -> str:
    def expand(variable: re.Match[str]) -> str:
        dollars, name = variable.groups()
        if dollars == "$$$":
            matches = node.get_multiple_matches(name)
            if not matches:
                return ""
            if isinstance(node, _RemoteNode):
                start = matches[0]._byte_range().start.byte
                end = matches[-1]._byte_range().end.byte
                return node._bridge.content[start:end].decode("utf-8")
            return source[matches[0].range().start.index:matches[-1].range().end.index]
        match = node.get_match(name)
        return match.text() if match is not None else variable[0]

    return _TEMPLATE.sub(expand, template)


def _has_errors(root) -> bool:
    if root.kind() == "ERROR":
        return True
    nodes = root.children()
    while nodes:
        node = nodes.pop()
        if node.kind() == "ERROR":
            return True
        if node.is_leaf():
            if not node.text():
                return True
        else:
            nodes.extend(node.children())
    return False


def parse(source: str, language: str) -> Tree:
    return _parse(source, _canonical(language), None)


def parse_file(filename: str | os.PathLike[str], language: str | None = None) -> Tree:
    path = Path(filename)
    name = _canonical(language) if language is not None else detect(path)
    if name is None:
        raise ValueError(f"Cannot detect the AST language of {path}; specify a language explicitly")
    return _parse(path.read_bytes().decode("utf-8"), name, str(path))


def _parse(source: str, language: str, filename: str | None) -> Tree:
    if SgRoot is None:
        return _parse_bridge(source, language, filename, _modules.get(language))
    node = SgRoot(source, language).root()
    return Tree(source, language, filename, node, _has_errors(node))


@dataclass(frozen=True, slots=True)
class _RawPosition:
    index: int
    line: int
    column: int


@dataclass(frozen=True, slots=True)
class _RawRange:
    start: _RawPosition
    end: _RawPosition


class _Bridge:
    def __init__(self, source: str, language: str, modules: str | None):
        self.content = source.encode("utf-8")
        self.source = source
        self.language = language
        self.env = _pm_env()
        if modules is not None:
            self.env["OMP_PM_MODULES"] = modules
        self.bun = self.env.get("OMP_PM_BUN") or shutil.which("bun")

    def request(self, op: str, **args):
        if not self.bun:
            raise BackendUnavailable("Native ast-grep-py is unavailable and no Bun executable was found")
        request = {"op": op, "source": self.source, "language": self.language, **args}
        try:
            result = subprocess.run(
                [self.bun, str(_BRIDGE)], input=json.dumps(request), capture_output=True,
                text=True, encoding="utf-8", env=self.env, timeout=20,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise BackendUnavailable(f"Cannot run the Bun AST bridge for {self.language}: {exc}") from exc
        if result.returncode:
            raise BackendUnavailable(f"Bun AST bridge failed for {self.language}: {result.stderr.strip()}")
        response = json.loads(result.stdout)
        if "error" in response:
            if response["phase"] == "load":
                raise BackendUnavailable(response["error"], response.get("code", "LANGUAGE_UNAVAILABLE"))
            raise RuntimeError(response["error"])
        return response["result"]


def _parse_bridge(source: str, language: str, filename: str | None, modules: str | None) -> Tree:
    bridge = _Bridge(source, language, modules)
    result = bridge.request("root")
    return Tree(source, language, filename, _RemoteNode(bridge, result["node"]), result["errors"])


class _RemoteNode:
    """A node address within one immutable source snapshot, not a native pointer."""

    def __init__(self, bridge: _Bridge, data: dict):
        self._bridge = bridge
        self._data = data

    def _byte_range(self) -> Range:
        span = self._data["range"]
        return Range(Position(**span["start"]), Position(**span["end"]))

    def range(self) -> _RawRange:
        span = self._byte_range()
        source = self._bridge.content

        def position(p: Position) -> _RawPosition:
            end = source[:p.byte].decode("utf-8")
            return _RawPosition(len(end), p.line, len(end) - end.rfind("\n") - 1)

        return _RawRange(position(span.start), position(span.end))

    def kind(self) -> str:
        return self._data["kind"]

    def text(self) -> str:
        span = self._byte_range()
        return self._bridge.content[span.start.byte:span.end.byte].decode("utf-8")

    def is_named(self) -> bool:
        return self._data["named"]

    def is_leaf(self) -> bool:
        return self._data["leaf"]

    def children(self) -> list[_RemoteNode]:
        return [_RemoteNode(self._bridge, data) for data in
                self._bridge.request("children", path=self._data["path"])]

    def named_children(self) -> list[_RemoteNode]:
        return [node for node in self.children() if node.is_named()]

    def child(self, index: int) -> _RemoteNode | None:
        children = self.children()
        return children[index] if 0 <= index < len(children) else None

    def parent(self) -> _RemoteNode | None:
        path = self._data["path"]
        return _RemoteNode(self._bridge, self._bridge.request("node", path=path[:-1])) if path else None

    def _find(self, pattern: str, single: bool) -> list[_RemoteNode]:
        captures = {name: len(dollars) == 3 for dollars, name in _CAPTURE.findall(pattern)}
        data = self._bridge.request("find", path=self._data["path"], pattern=pattern,
                                    captures=captures, single=single)
        return [_RemoteNode(self._bridge, match) for match in data]

    def find(self, pattern: str) -> _RemoteNode | None:
        matches = self._find(pattern, True)
        return matches[0] if matches else None

    def find_all(self, pattern: str) -> list[_RemoteNode]:
        return self._find(pattern, False)

    def get_match(self, name: str) -> _RemoteNode | None:
        data = self._data.get("captures", {}).get(name)
        return _RemoteNode(self._bridge, data) if isinstance(data, dict) else None

    def get_multiple_matches(self, name: str) -> list[_RemoteNode]:
        data = self._data.get("captures", {}).get(name)
        return [_RemoteNode(self._bridge, item) for item in data] if isinstance(data, list) else []
