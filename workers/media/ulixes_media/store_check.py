"""Live check of the worker's object store: python -m ulixes_media.store_check  (pnpm storage:check:worker)

Exercises cfg.store (local directory or the S3 bucket) the way jobs and the sweeper use it, under a throwaway
`storage-check/<uuid>` prefix, then removes everything it wrote. Prints no secrets.
"""
from __future__ import annotations

import hashlib
import os
import sys
import tempfile
import time
import uuid
from pathlib import Path

from .config import Config

failures = 0


def check(ok: bool, msg: str) -> None:
    global failures
    print(f"{'PASS' if ok else 'FAIL'} {msg}", flush=True)
    failures += not ok


def main() -> int:
    cfg = Config.from_env()
    store = cfg.store
    where = f"bucket {cfg.s3['bucket']} at {cfg.s3['endpoint']}" if cfg.s3 else f"dir {cfg.storage_dir}"
    print(f"storage: {store.driver} {where}")
    prefix = f"storage-check/{uuid.uuid4()}"
    t0 = time.time()
    tmp = Path(tempfile.mkdtemp(prefix="ulixes-store-check-"))
    try:
        # Large enough to be sent in several parts (64 MB parts), as rendered exports and proxies can be.
        big = tmp / "big.bin"
        with open(big, "wb") as f:
            for _ in range(70):
                f.write(os.urandom(1024 * 1024))
        want = hashlib.sha256(big.read_bytes()).hexdigest()
        size = big.stat().st_size
        store.put_file(big, f"{prefix}/exports/out.mp4")
        check(store.size(f"{prefix}/exports/out.mp4") == size, f"70 MB file uploaded in parts ({time.time() - t0:.1f} s)")

        local = store.fetch(f"{prefix}/exports/out.mp4")
        check(hashlib.sha256(local.read_bytes()).hexdigest() == want, "fetched copy matches byte for byte")

        store.put_bytes(f"{prefix}/transcripts/run.json", b'{"words":[]}')
        check(store.read_bytes(f"{prefix}/transcripts/run.json") == b'{"words":[]}', "small object written and read back")
        check(store.exists(f"{prefix}/transcripts/run.json") and not store.exists(f"{prefix}/nothing.json"), "exists() tells present from missing")

        names = {e.name: e.is_dir for e in store.children(prefix)}
        check(names == {"exports": True, "transcripts": True}, f"children() lists the two sub-prefixes ({sorted(names)})")
        files = store.children(f"{prefix}/exports")
        check([e.name for e in files] == ["out.mp4"] and time.time() - files[0].mtime < 3600, "children() of a prefix lists the file with a recent time")

        out = tmp / "copy.mp4"
        store.get_file(f"{prefix}/exports/out.mp4", out)
        check(out.stat().st_size == size, "get_file copies the object to a local path")

        used, count = store.usage()
        check(used >= size and count >= 2, f"usage() measures the storage: {used / 1024**3:.2f} GB in {count} objects")

        check(store.delete_prefix(f"{prefix}/exports"), "delete_prefix removes a prefix")
        check(not store.exists(f"{prefix}/exports/out.mp4"), "deleted object is gone")
        check(not store.delete_prefix(f"{prefix}/exports"), "deleting it again finds nothing (sweeper re-runs are harmless)")
        check(store.delete_prefix(prefix) and store.children(prefix) == [], "whole check prefix removed")
    except Exception as e:  # report, then clean up
        check(False, f"{type(e).__name__}: {e}")
    finally:
        try:
            store.delete_prefix(prefix)
            if not store.children("storage-check"):
                store.delete_prefix("storage-check")
        except Exception:
            pass
        import shutil

        shutil.rmtree(tmp, ignore_errors=True)
    print(f"{failures} check(s) FAILED" if failures else f"all worker storage checks passed ({time.time() - t0:.1f} s)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
