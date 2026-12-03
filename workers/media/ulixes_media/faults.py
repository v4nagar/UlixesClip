"""Crash-injection points for reliability tests (JOB-01).

`ULIXES_FAULT=<name>` makes the process exit immediately with code 137 when execution reaches that point, the way
`kill -9` would: no `finally` blocks, no commit. The open transaction is rolled back by Postgres when the connection
drops. Unset (the default), `point()` does nothing. Never set it outside tests.
"""
from __future__ import annotations

import os
import sys


def point(name: str) -> None:
    if os.environ.get("ULIXES_FAULT") == name:
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(137)
