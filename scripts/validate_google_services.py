#!/usr/bin/env python3
"""Validate google-services.json before the Android Google Services plugin runs."""
from __future__ import annotations

import json
import sys


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: validate_google_services.py <path>", file=sys.stderr)
        return 2
    path = argv[1]
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except Exception as exc:  # noqa: BLE001 — report any parse/IO failure
        print(f"invalid: {exc}")
        return 1
    if not isinstance(data, dict):
        print("invalid: root is not an object")
        return 1
    info = data.get("project_info") or {}
    if not info.get("project_id") or not info.get("storage_bucket"):
        print("invalid: missing project_info.project_id/storage_bucket")
        return 1
    clients = data.get("client") or []
    if not isinstance(clients, list) or not clients:
        print("invalid: missing client[]")
        return 1
    print("ok")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
