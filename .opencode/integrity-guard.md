# Integrity guard (standing instruction — silent-corruption protection)

This repo lives on D:, which has produced silent file corruption (invalid UTF-8 bytes appearing inside previously valid files: `HANDOFF.md` and `.opencode/notify-done.md`, both repaired 2026-12-12/13). Guard against it:

1. **Verify after you edit.** After editing any text file, read it back (or decode-check it) before moving on. If a read/edit reports invalid UTF-8 or binary garbage, stop — do not edit that file in place.
2. **Restore before writing.** A corrupt file is restored, never patched over blindly: run `python scripts/integrity-check.py --restore <path>` (tries the C: backup mirror first, then git `HEAD:`; preserves the corrupt original under the backup's `corrupt-history/`). Verify the restored file decodes, then continue.
3. **Back up before session end.** After significant changes (and always before ending a session that touched `HANDOFF.md`, `.opencode/**`, `opencode.json`, or `scripts/`), run `python scripts/integrity-check.py --backup`. It scans all tracked text files + critical paths for invalid UTF-8 and mirrors critical files to `%USERPROFILE%\.opencode-backup\Automation-Ecosystem-clean\latest` (another drive) plus timestamped snapshots (last 5 kept). Report any CORRUPT lines in your final message — a nonzero exit is a finding, not a task failure to hide.
4. **Git is the real backup only when committed/pushed.** `.opencode/**` and `opencode.json` are untracked until the user commits them; the C: mirror covers disk corruption, not loss of the whole drive. Remind the user to commit + push `HANDOFF.md`, `.opencode/`, `opencode.json`, and `scripts/integrity-check.py` promptly after changes.
5. **Disk itself:** `chkdsk D: /scan` needs an elevated PowerShell (the agent shell gets Access Denied). If corruption recurs, say so in chat and recommend the elevated run again — do not attempt `chkdsk /f` from the agent shell.

Detection first, restore second, edit third.
