"""Read-only JSON AST rule search and workspace edit plans."""

from __future__ import annotations

import json
import os
from pathlib import Path
from subprocess import PIPE, Popen

_HELPER = Path(__file__).resolve().with_name("omp-ast") / "rules.js"


def _request(operation, root, rule, include, max_files, max_matches, **payload):
    bun = os.environ.get("OMP_PM_BUN") or os.environ.get("PI_OMP_PM_BUN") or "bun"
    options = {"maxFiles": max_files, "maxMatches": max_matches}
    if include is not None:
        options["include"] = True
    if "format" in payload:
        options["format"] = payload.pop("format")
    request = {"operation": operation, "root": os.fspath(root), "rule": rule, "options": options, **payload}
    env = {**os.environ, "BUN_BE_BUN": "1"}
    with Popen([bun, os.fspath(_HELPER)], stdin=PIPE, stdout=PIPE, encoding="utf-8", env=env) as child:
        def send(message):
            child.stdin.write(json.dumps(message, ensure_ascii=True, allow_nan=False) + "\n")
            child.stdin.flush()

        try:
            send(request)
            for line in child.stdout:
                message = json.loads(line)
                if "error" in message:
                    raise ValueError(message["error"])
                if "value" in message:
                    return message["value"]
                send({"value": bool(include(message["include"]))})
            raise RuntimeError(f"Bun rules helper exited without a result (exit {child.wait()})")
        except BaseException:
            child.kill()
            raise


def search(root, rule, *, include=None, max_files=1000, max_matches=100):
    """Find matches with half-open UTF-8 byte spans, optionally filtered by include(path)."""
    return _request("search", root, rule, include, max_files, max_matches)


def preview_rule(root, rule, *, include=None, max_files=1000, max_matches=100, format=True):
    """Find matches and prepare an edit plan without changing workspace files."""
    return _request("previewRule", root, rule, include, max_files, max_matches, format=format)


def preview_matches(root, rule, matches, *, include=None, max_files=1000, max_matches=100, format=True):
    """Plan edits for filtered search results, rejecting changed targets."""
    return _request("previewMatches", root, rule, include, max_files, max_matches, matches=matches, format=format)


__all__ = ["search", "preview_rule", "preview_matches"]
