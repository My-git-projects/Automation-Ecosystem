#!/usr/bin/env python3
"""Integrity guardrail against silent file corruption (e.g. D: NTFS errors).

Checks that text files decode as UTF-8, mirrors critical files to a backup
directory on another drive, and can restore a corrupted file from the backup
or from git HEAD (whichever verifies clean first).

Usage:
  python scripts/integrity-check.py                 # scan only
  python scripts/integrity-check.py --backup        # scan + mirror backup
  python scripts/integrity-check.py --verify-backup # compare vs backup
  python scripts/integrity-check.py --restore PATH  # restore one file

Backup root: --backup-dir DIR, else $INTEGRITY_BACKUP_DIR, else
%USERPROFILE%\\.opencode-backup\\Automation-Ecosystem-clean
Exit codes: 0 ok, 1 corruption/mismatch found, 2 usage/restore failure.
"""
import argparse
import hashlib
import pathlib
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime

ROOT = pathlib.Path(__file__).resolve().parent.parent
TEXT_EXT = {".md", ".json", ".jsonc", ".ts", ".js", ".mjs", ".py", ".go",
            ".css", ".html", ".ps1", ".bat", ".txt", ".csv", ".toml", ".yaml", ".yml"}
CRITICAL_FILES = ["HANDOFF.md", "AGENTS.md", "opencode.json", "scripts/integrity-check.py"]
CRITICAL_DIRS = [".opencode"]


def default_backup_dir() -> pathlib.Path:
    import os
    env = os.environ.get("INTEGRITY_BACKUP_DIR")
    if env:
        return pathlib.Path(env)
    return pathlib.Path.home() / ".opencode-backup" / "Automation-Ecosystem-clean"


def decode_ok(data: bytes) -> bool:
    try:
        data.decode("utf-8")
        return True
    except UnicodeDecodeError:
        return False


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def critical_paths() -> list[pathlib.Path]:
    out: list[pathlib.Path] = []
    for rel in CRITICAL_FILES:
        p = ROOT / rel
        if p.is_file():
            out.append(p)
    for rel in CRITICAL_DIRS:
        d = ROOT / rel
        if d.is_dir():
            out += [p for p in d.rglob("*") if p.is_file()]
    return sorted(set(out))


def scan_paths() -> list[pathlib.Path]:
    """Tracked text files (via git) + critical paths. Fast and relevant."""
    paths: dict[str, pathlib.Path] = {}
    try:
        listed = subprocess.run(["git", "ls-files"], cwd=ROOT, capture_output=True,
                                text=True, timeout=60, check=True).stdout.splitlines()
        for rel in listed:
            p = ROOT / rel
            if p.is_file() and p.suffix.lower() in TEXT_EXT and p.stat().st_size <= 5_000_000:
                paths[rel] = p
    except Exception:
        pass  # fall back to critical paths only
    for p in critical_paths():
        paths[str(p.relative_to(ROOT)).replace("\\", "/")] = p
    return [paths[k] for k in sorted(paths)]


def scan() -> int:
    bad = []
    files = scan_paths()
    for p in files:
        try:
            data = p.read_bytes()
        except OSError as e:
            bad.append((p, f"unreadable: {e}"))
            continue
        try:
            data.decode("utf-8")
        except UnicodeDecodeError as e:
            bad.append((p, f"invalid UTF-8 at byte {e.start}"))
    for p, why in bad:
        print(f"CORRUPT {p.relative_to(ROOT)}: {why}")
    print(f"scanned {len(files)} files, corrupt: {len(bad)}")
    return 1 if bad else 0


def mirror_backup(backup_root: pathlib.Path) -> int:
    latest = backup_root / "latest"
    desired = {}
    for p in critical_paths():
        rel = p.relative_to(ROOT)
        desired[rel] = p
    if (ROOT / "HANDOFF.md").is_file():
        desired[pathlib.Path("HANDOFF.md")] = ROOT / "HANDOFF.md"
    for rel, src in desired.items():
        dst = latest / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
    # prune stale files from mirror
    if latest.is_dir():
        for old in latest.rglob("*"):
            if old.is_file() and old.relative_to(latest) not in desired:
                old.unlink()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    snap = backup_root / "history" / stamp
    for rel, src in desired.items():
        dst = snap / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
    snaps = sorted((backup_root / "history").iterdir()) if (backup_root / "history").is_dir() else []
    for old in snaps[:-5]:
        shutil.rmtree(old)
    print(f"backup: {len(desired)} files -> {latest} (+ snapshot {stamp})")
    return 0


def verify_backup(backup_root: pathlib.Path) -> int:
    latest = backup_root / "latest"
    if not latest.is_dir():
        print(f"no backup found at {latest}; run with --backup first")
        return 1
    problems = 0
    for p in critical_paths():
        rel = p.relative_to(ROOT)
        b = latest / rel
        if not b.is_file():
            print(f"MISSING-IN-BACKUP {rel}")
            problems += 1
            continue
        cur, bak = p.read_bytes(), b.read_bytes()
        if not decode_ok(cur) and decode_ok(bak):
            print(f"CORRUPT-CURRENT (backup clean, restorable) {rel}")
            problems += 1
        elif sha(cur) != sha(bak):
            print(f"CHANGED since backup {rel}")
    stale = [f for f in latest.rglob("*") if f.is_file()
             and f.relative_to(latest) not in {p.relative_to(ROOT) for p in critical_paths()}]
    for f in stale:
        print(f"STALE-IN-BACKUP {f.relative_to(latest)}")
        problems += 1
    print("verify-backup problems:", problems)
    return 1 if problems else 0


def restore(rel: str, backup_root: pathlib.Path) -> int:
    rel_p = pathlib.Path(rel.replace("\\", "/"))
    target = ROOT / rel_p
    candidates: list[tuple[str, bytes]] = []
    b = backup_root / "latest" / rel_p
    if b.is_file():
        candidates.append((f"backup {b}", b.read_bytes()))
    try:
        safe = subprocess.run(["git", "show", f"HEAD:{rel}"], cwd=ROOT,
                              capture_output=True, timeout=60)
        if safe.returncode == 0:
            candidates.append((f"git HEAD:{rel}", safe.stdout))
    except Exception:
        pass
    for label, data in candidates:
        if not decode_ok(data):
            print(f"skip {label}: also not valid UTF-8")
            continue
        if target.is_file() and not decode_ok(target.read_bytes()):
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            keep = backup_root / "corrupt-history" / f"{stamp}-{target.name}"
            keep.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, keep)
            print(f"preserved corrupt original -> {keep}")
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=target.parent, suffix=".restore-tmp")
        try:
            with open(fd, "wb") as f:
                f.write(data)
            pathlib.Path(tmp).replace(target)
        finally:
            if pathlib.Path(tmp).exists():
                pathlib.Path(tmp).unlink()
        print(f"restored {rel} from {label} ({len(data)} bytes, sha {sha(data)[:12]})")
        return 0
    print(f"cannot restore {rel}: no clean source (backup/git) found")
    return 2


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--backup", action="store_true", help="mirror critical files after scan")
    ap.add_argument("--backup-dir", default=None)
    ap.add_argument("--verify-backup", action="store_true")
    ap.add_argument("--restore", default=None, metavar="PATH")
    args = ap.parse_args()
    backup_root = pathlib.Path(args.backup_dir) if args.backup_dir else default_backup_dir()

    if args.restore:
        return restore(args.restore, backup_root)
    rc = scan()
    if args.backup and rc == 0:
        rc = mirror_backup(backup_root) or rc
    if args.verify_backup:
        rc = verify_backup(backup_root) or rc
    return rc


if __name__ == "__main__":
    sys.exit(main())
