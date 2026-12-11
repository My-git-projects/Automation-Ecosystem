#!/usr/bin/env python3
"""Two-location cold tiering for the home-server (runs on the Centrino).

Policy (agreed 2026-12-10):
  * New uploads land in HOME_STORAGE_DIR (D drive) and stay there.
  * A file moves to the main-PC cold share (HOME_COLD_DIR mount, e.g.
    /mnt/cold <- \\\\MAIN-PC\\Share\\ColdFiles) only when manually redirected
    (--cold <rel>) or when it has NOT been accessed for HOME_COLD_IDLE_DAYS
    (default 7). "Accessed" is any HTTP content/thumb request, recorded by
    the server in <HOME_DATA_DIR>/file-access.json as
    {"files": {rel: lastAccessUnix}, "coldAt": {rel: coldMoveUnix}}.
  * A cold file whose lastAccess is newer than its coldAt (it was accessed
    after being moved cold) moves back to the storage dir, same relative path.
  * Relative paths are preserved in both directions.

Runs every 15 minutes via deploy/cold-tier.cron (busybox crond). Cross-device moves
are streamed copies (shutil.copy2 streams in chunks — safe on 2 GB RAM),
verified by size, then the source is deleted. Stdlib only.
"""
import fcntl
import json
import os
import shutil
import sys
import time

STORAGE = os.environ.get("HOME_STORAGE_DIR", "/srv/home")
COLD = os.environ.get("HOME_COLD_DIR", "/mnt/cold")
DATA = os.environ.get("HOME_DATA_DIR", "/srv/home-server/data")
RECORD = os.path.join(DATA, "file-access.json")
IDLE_DAYS = int(os.environ.get("HOME_COLD_IDLE_DAYS", "7"))
LOCK = os.path.join(DATA, "cold-tier.lock")
_log = lambda *a: print("[cold-tier]", *a, flush=True)


def load_record():
    try:
        with open(RECORD, encoding="utf-8") as fh:
            rec = json.load(fh)
    except (OSError, ValueError):
        rec = {}
    rec.setdefault("files", {})
    rec.setdefault("coldAt", {})
    return rec


def save_record(rec):
    tmp = f"{RECORD}.tmp-{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(rec, fh, indent=1, sort_keys=True)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, RECORD)


def rels(root):
    """All regular files under root as slash-relative paths (+mtime)."""
    out = {}
    for dirpath, _dirs, names in os.walk(root):
        for name in names:
            if name.startswith(".") or name.endswith(".part"):
                continue
            full = os.path.join(dirpath, name)
            try:
                st = os.stat(full)
            except OSError:
                continue
            out[os.path.relpath(full, root).replace(os.sep, "/")] = int(st.st_mtime)
    return out


def move_file(src, dst):
    """Streamed copy to a .part sibling, size-verify, rename, delete src."""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    part = dst + ".part"
    shutil.copy2(src, part)
    if os.path.getsize(part) != os.path.getsize(src):
        os.remove(part)
        raise IOError(f"size mismatch copying {src} -> {dst}")
    os.replace(part, dst)
    try:
        st = os.stat(STORAGE)
        os.chown(dst, st.st_uid, st.st_gid)
    except OSError:
        pass
    os.remove(src)
    _log(f"moved {src} -> {dst}")


def prune_empty(root):
    for dirpath, dirs, files in os.walk(root, topdown=False):
        if dirpath != root and not dirs and not files:
            try:
                os.rmdir(dirpath)
            except OSError:
                pass


def run(rec):
    now = int(time.time())
    store_rels = rels(STORAGE)
    changed = False
    # Seed missing entries from mtime so never-accessed files age out.
    for rel, mt in store_rels.items():
        if rel not in rec["files"]:
            rec["files"][rel] = mt
            changed = True
    cold_rels = rels(COLD) if os.path.isdir(COLD) else {}
    for rel, mt in cold_rels.items():
        rec["files"].setdefault(rel, mt)
        rec["coldAt"].setdefault(rel, mt)
        changed = True

    # Hot -> cold: idle longer than the threshold.
    for rel in sorted(store_rels):
        if rel in rec["coldAt"]:
            continue
        last = rec["files"].get(rel, store_rels[rel])
        if now - last > IDLE_DAYS * 86400:
            dst = os.path.join(COLD, *rel.split("/"))
            if os.path.exists(dst):
                _log(f"skip {rel}: already in cold folder")
                continue
            try:
                move_file(os.path.join(STORAGE, *rel.split("/")), dst)
                rec["coldAt"][rel] = now
                changed = True
            except OSError as exc:
                _log(f"ERROR moving {rel} cold: {exc}")

    # Cold -> hot: accessed after the cold move.
    for rel in sorted(cold_rels):
        if rec["files"].get(rel, 0) > rec["coldAt"].get(rel, 0):
            src = os.path.join(COLD, *rel.split("/"))
            dst = os.path.join(STORAGE, *rel.split("/"))
            if os.path.exists(dst):
                _log(f"skip {rel}: already in storage")
                continue
            try:
                move_file(src, dst)
                del rec["coldAt"][rel]
                changed = True
            except OSError as exc:
                _log(f"ERROR moving {rel} hot: {exc}")
    if cold_rels:
        prune_empty(COLD)
    return changed


def manual(rec, rel, dest_cold):
    rel = rel.replace("\\", "/").strip("/")
    src_root, dst_root = (STORAGE, COLD) if dest_cold else (COLD, STORAGE)
    src = os.path.join(src_root, *rel.split("/"))
    dst = os.path.join(dst_root, *rel.split("/"))
    if not os.path.isfile(src):
        _log(f"ERROR: {src} not found")
        return 1
    if os.path.exists(dst):
        _log(f"ERROR: {dst} already exists")
        return 1
    move_file(src, dst)
    now = int(time.time())
    rec["files"].setdefault(rel, now)
    if dest_cold:
        rec["coldAt"][rel] = now
    else:
        rec["coldAt"].pop(rel, None)
        rec["files"][rel] = now
    save_record(rec)
    return 0


def main(argv):
    if not os.path.isdir(COLD):
        _log(f"cold mount {COLD} not present — skipping (tiering inactive)")
        return 0
    os.makedirs(DATA, exist_ok=True)
    lock_fh = open(LOCK, "w")
    try:
        fcntl.flock(lock_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        _log("another cold-tier run holds the lock — skipping")
        return 0
    rec = load_record()
    if len(argv) == 2 and argv[0] in ("--cold", "--hot"):
        return manual(rec, argv[1], argv[0] == "--cold")
    if run(rec):
        save_record(rec)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
