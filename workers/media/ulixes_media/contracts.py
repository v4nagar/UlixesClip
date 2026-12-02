"""Loads the canonical JSON Schemas from packages/contracts (single source of truth).

Set ULIXES_CONTRACTS_DIR to override the location (e.g. inside a container image).
"""
from __future__ import annotations

import copy
import json
import os
from functools import lru_cache
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

SCHEMA_NAMES = ("composition", "transcript", "edit-operation", "api-error")


def contracts_root() -> Path:
    env = os.environ.get("ULIXES_CONTRACTS_DIR")
    if env:
        return Path(env)
    return Path(__file__).resolve().parents[3] / "packages" / "contracts"


def fixtures_dir() -> Path:
    return contracts_root() / "fixtures"


@lru_cache(maxsize=None)
def _registry() -> Registry:
    resources = []
    for name in SCHEMA_NAMES:
        schema = json.loads((contracts_root() / "schemas" / f"{name}.schema.json").read_text("utf8"))
        resources.append((schema["$id"], Resource.from_contents(schema)))
    return Registry().with_resources(resources)


@lru_cache(maxsize=None)
def validator(name: str) -> Draft202012Validator:
    schema = json.loads((contracts_root() / "schemas" / f"{name}.schema.json").read_text("utf8"))
    return Draft202012Validator(schema, registry=_registry())


def schema_issues(name: str, doc: Any) -> list[dict[str, str]]:
    return [
        {"code": "schema", "path": "/" + "/".join(str(p) for p in e.absolute_path), "message": e.message}
        for e in validator(name).iter_errors(doc)
    ]


def merge_patch(target: Any, patch: Any) -> Any:
    """RFC 7386 JSON merge patch (arrays replace wholesale)."""
    if not isinstance(patch, dict):
        return copy.deepcopy(patch)
    out = copy.deepcopy(target) if isinstance(target, dict) else {}
    for k, v in patch.items():
        if v is None:
            out.pop(k, None)
        else:
            out[k] = merge_patch(out.get(k), v)
    return out
