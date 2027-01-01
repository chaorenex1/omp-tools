"""Read-only workspace discovery and plans, with explicit, checked apply."""

from __future__ import annotations

import json
import os
from pathlib import Path
from subprocess import PIPE, Popen

_HELPER = Path(__file__).resolve().with_name("omp-ast") / "workspace.js"


def _request(operation, *, include=None, rewrite=None, options, **payload):
    if include is not None:
        options["include"] = True
    bun = os.environ.get("OMP_PM_BUN") or os.environ.get("PI_OMP_PM_BUN") or "bun"
    env = {**os.environ, "BUN_BE_BUN": "1"}
    with Popen([bun, os.fspath(_HELPER)], stdin=PIPE, stdout=PIPE, encoding="utf-8", env=env) as child:
        def send(message):
            child.stdin.write(json.dumps(message, ensure_ascii=True, allow_nan=False) + "\n")
            child.stdin.flush()

        try:
            send({"operation": operation, "options": options, **payload})
            for line in child.stdout:
                message = json.loads(line)
                if "error" in message:
                    raise ValueError(message["error"])
                if "value" in message:
                    return message["value"]
                if message["callback"] == "include":
                    value = bool(include(*message["args"]))
                elif message["callback"] == "hasErrors":
                    try:
                        from omp_ast import parse

                        value = parse(*message["args"]).has_errors()
                    except Exception as error:
                        send({"error": str(error)})
                        continue
                else:
                    result = rewrite(*message["args"])
                    value = {"text": result.text, "diff": result.diff}
                    count = getattr(result, "count", None)
                    if count is not None:
                        value["count"] = count
                    edits = getattr(result, "edits", None)
                    if edits is not None:
                        value["edits"] = edits
                send({"value": value})
            raise RuntimeError(f"Bun workspace helper exited without a result (exit {child.wait()})")
        except BaseException:
            child.kill()
            raise


def scan(root, *, include=None, max_files=1000):
    """Return sorted slash-separated paths, optionally filtered by include(path)."""
    return _request("scan", root=os.fspath(root), include=include, options={"maxFiles": max_files})


def preview(root, rewrite_or_edits, *, include=None, max_files=1000, max_matches=100, format=True):
    """Preview UTF-8 byte edits (optionally with a source sha256) or a rewrite callback."""
    options = {"maxFiles": max_files, "maxMatches": max_matches, "format": format}
    if callable(rewrite_or_edits):
        return _request("preview", root=os.fspath(root), rewrite=rewrite_or_edits, include=include, options=options)
    if not isinstance(rewrite_or_edits, list):
        raise TypeError("Expected a rewrite function or a list of edits")
    return _request("preview", root=os.fspath(root), edits=rewrite_or_edits, include=include, options=options)


def apply(plan, *, max_matches=None):
    """Check and stage the plan, then publish it or attempt to roll back earlier writes.

    A failed result reports each path's status, including rolled_back,
    rollback_conflict (safety check failed), or rollback_failed (restore failed).
    """
    options = {} if max_matches is None else {"maxMatches": max_matches}
    return _request("apply", plan=plan, options=options)


__all__ = ["scan", "preview", "apply"]
