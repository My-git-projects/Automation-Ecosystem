# Home Server — private LAN website for the old Centrino laptop

A single static Go binary (stdlib only, cross-compiled `linux/386`) serving a
family portal on the repurposed 32-bit laptop: sign-in with roles/permissions,
a file manager for photos/videos/documents, a thumbnail cache, and a tile that
redirects to the **Automation Ecosystem Command Center running on the main PC**
(the Centrino only ever *shows* the frontend tile + an online indicator — all
test work stays on the main system).

Design decisions (from the planning session):

- **32-bit target** → no Node (official `linux-x86` builds are long gone); one
  Go binary, ~7.5 MB, idle RAM in the tens of MB. **Alpine Linux (x86 i386)**
  — very lightweight; the static `linux/386` binary runs unchanged on musl.
- **Auth reuses the Command Center login rules** (`dashboard/phase3/server/auth.js`):
  scrypt hashes (Go implementation is vector-verified compatible with Node's),
  HMAC session cookie 12h, 5-fail/15-min lockout, same username/password rules.
- **Roles `admin` / `owner` / `family` only (MVP; legacy editor/viewer names auto-migrate)** with editable permission
  bundles + per-user extra/deny overrides, managed **in the Admin UI**
  (no CLI needed day-to-day). A **last-admin safeguard** rejects any
  users/roles change that would leave no active admin holding
  `users.manage` + `roles.manage`.
- **Storage is the internal HDD only.** No external backup — accepted risk;
  mitigations are the trash bin, disk-full guards, SMART checks, and keeping
  originals on phones for anything precious.
- **Day/night themes (p5c):** the ☾/☀ toggle in the title bar (and on the
  login card) switches between **day = neo-brutalist** (`styles-day.css`) and
  **night = glassmorphism** (`styles-night.css`). First visit follows the
  device's `prefers-color-scheme`; the choice then persists per browser in
  `localStorage["home-theme"]`.

---

## Develop / build (main PC, Windows)

Prereq: Go ≥ 1.22 (`winget install GoLang.Go`).

```powershell
cd D:\Automation-Ecosystem-clean\home-server
.\build.ps1            # vet + test + linux/386 + windows binaries into dist\
go test ./...          # unit + httptest integration suites
```

Run locally for a smoke test:

```powershell
$env:HOME_DATA_DIR   = "$env:TEMP\home-data"
$env:HOME_STORAGE_DIR= "$env:TEMP\home-storage"
$env:HOME_ADDR       = "127.0.0.1:18080"
$env:HOME_ECO_URL    = "http://127.0.0.1:3000"
$env:HOME_USER_PASSWORD = "Admin1!"
.\dist\home-server-windows-amd64.exe create-user admin --role admin
.\dist\home-server-windows-amd64.exe      # serve
# open http://127.0.0.1:18080
```

### Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `HOME_ADDR` | `0.0.0.0:8080` | Listen address |
| `HOME_DATA_DIR` | `data` | App state: `auth/`, links, audit log, trash, thumbs, meta |
| `HOME_STORAGE_DIR` | `<data>/storage` | The collection: `photos/ videos/ docs/ shared/ personal/<user>/` |
| `HOME_COLD_DIR` | — (tiering off) | Mount point of the main-PC cold share (e.g. `/mnt/cold` ← `\\MAIN-PC\ColdFiles`); enables cold-hit stamps + startup seeding of cold files |
| `HOME_ECO_URL` | `http://127.0.0.1:3000` | Main-PC Command Center base (tile seeding + status ping source; the editable UI tile wins when set) |
| `HOME_THUMB_CACHE_MB` | `2048` | Thumbnail/preview cache cap (LRU-pruned) |
| `HOME_USER_PASSWORD` | — | CLI password input (else stdin prompt) |

---

## Install on the Centrino (Alpine x86 i386, headless)

1. **Install Alpine (x86 i386)** from the minirootfs tarball
   (`https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/x86/alpine-minirootfs-*.tar.gz`,
   adjust the release) or the i386 ISO. Partition manually:
   - ~10 GB `/` on the C drive (30 GB) for the OS, **the rest of C free**,
     and the D drive (~40 GB) as a second partition mounted at `/srv/home`
     (your photos survive an OS reinstall).
   - Give the machine a name like `home-server` (used for the mDNS name below).
2. **Packages:** `apk add openssh shadow cifs-utils python3 openrc smartmontools`
   (all verified in Alpine's main/community repos for x86; `python3` is only
   for the cold-tier mover). Then:
   `rc-update add sshd default` and `rc-update add crond default`.
   There is no firewall package wired up here, and no avahi (`.local` names
   may not resolve — use the reserved IP).
3. **Service user + dirs** (BusyBox `adduser`, no systemd):
   ```bash
   addgroup -S home-server
   adduser -S -D -H -h /srv/home-server -s /sbin/nologin -G home-server home-server
   mkdir -p /srv/home-server/data /srv/home /opt/home-server
   chown -R home-server:home-server /srv/home-server /srv/home
   ```
   Note: Alpine has no logind, so there is no lid-suspend config to change;
   if the laptop suspends on lid-close, disable it in BIOS/ACPI instead.
6. **Copy the binary** from the main PC:
   ```powershell
   scp dist\home-server-linux-386 <user>@<laptop-ip>:/tmp/home-server
   ```
   ```bash
   sudo install -m 0755 /tmp/home-server /opt/home-server/home-server
   ```
7. **Environment file** `/etc/home-server.env`:
   ```
   HOME_ADDR=0.0.0.0:8080
   HOME_DATA_DIR=/srv/home-server/data
   HOME_STORAGE_DIR=/srv/home
   HOME_COLD_DIR=/mnt/cold
   HOME_ECO_URL=http://<MAIN-PC-LAN-IP>:3000
   ```
   (Point the main PC at a fixed IP via a router DHCP reservation; do the same
   reservation for the laptop, e.g. `192.168.1.50`.)
8. **Install the init script:** copy `deploy/home-server.init` to
   `/etc/init.d/home-server`, then:
   ```bash
   chmod +x /etc/init.d/home-server
   rc-update add home-server default
   rc-service home-server start
   rc-service home-server status    # check it is listening
   tail -n 20 /var/log/home-server.err
   ```
   (The old systemd unit's `MemoryMax=600M`/`ProtectSystem` hardening has no
   OpenRC equivalent and was dropped; the daemon runs as `home-server`.)
9. **First admin (CLI bootstrap only):**
   ```bash
   export HOME_DATA_DIR=/srv/home-server/data HOME_STORAGE_DIR=/srv/home
   export HOME_USER_PASSWORD='Admin1!'     # temporary; change it in the UI right after
   sudo -E /opt/home-server/home-server create-user admin --role admin
   ```
   (On Alpine use `su -c '...' home-server` or run as root with the env
   exported; `sudo` is not part of the base install.)
   Then sign in at `http://home-server.local:8080` (or the reserved IP),
   change the password under **Profile**, and create everyone else in
   **Admin → Users** (temp password + forced change at first login).

Adding files later: upload in the UI, or copy over SSH/SCP/rsync into
`/srv/home/photos|videos|docs|shared` (keep ownership `home-server`).
Rename/move/delete from the UI afterwards — the server keeps the audit log.

### Cold tiering (D drive hot, main-PC share cold)

Until a bigger drive is fitted, only the ~40 GB D drive is "hot": uploads land
in `HOME_STORAGE_DIR` and stay there. Files idle for **7 days** are moved to
the main PC's cold share; a cold file that is accessed again is moved back.
Access = any `GET /api/files/content|thumb` request; the server records
last-access per logical path in `<data>/file-access.json`
(`{"files": {rel: unix}, "coldAt": {rel: unix}}`, seeded at startup with every
file's mtime). A request for a cold-only file stamps the record and answers
`503 FILE_IN_COLD_STORAGE` ("being brought back — try again shortly"); the
mover restores it within one cycle (≤15 min). Moves are streamed
copy+verify+delete with relative paths preserved (`photos/x.jpg` →
`ColdFiles/photos/x.jpg`).

1. **On the main PC:** create the share `ColdFiles` (e.g. `D:\ColdFiles`),
   share it read/write for the laptop's account.
2. **On the Centrino:**
   ```bash
   apk add cifs-utils
   mkdir -p /mnt/cold
   # Credentials file (mode 0600, owned by root) — username=/password= lines.
   # NOTE (verified live): the Windows account password is required, a
   # Windows Hello PIN does NOT work for SMB. Alpine's busybox `mount` has
   # no cifs support, so mount via mount.cifs (not fstab). Persistence is
   # a dedicated OpenRC service (deploy/coldmount.init + deploy/cold-mount.sh,
   # installed to /etc/init.d/coldmount + /usr/local/bin/cold-mount.sh,
   # `rc-update add coldmount default`): it needs `net`, mounts in the
   # background with retries, and re-checks every 30s — boot never blocks
   # on it. (rc.local was tried first and abandoned: the foreground mount
   # can hang boot when DHCP/network isn't ready yet.)
   modprobe cifs
   /usr/sbin/mount.cifs //<MAIN-PC-LAN-IP>/ColdFiles /mnt/cold -o credentials=/etc/home-server-smb.cred,uid=home-server,gid=home-server,file_mode=0660,dir_mode=0770
   touch /mnt/cold/.probe-ok && rm /mnt/cold/.probe-ok
   ```
3. **Env:** add `HOME_COLD_DIR=/mnt/cold` and `HOME_COLD_IDLE_DAYS=7`
   (optional) to `/etc/home-server.env`, restart the service. The server
   itself never writes to the cold share — only the mover does.
4. **Install the mover + cron entry:**
   ```bash
   install -m 0755 deploy/cold-tier.py /opt/home-server/cold-tier.py
   cp deploy/cold-tier.cron /etc/crontabs/root
   rc-service crond start   # busybox crond; also rc-update add crond default
   ```
   Manual one-off redirect (same mover, skips the idle rule):
   ```bash
   sudo -E python3 /opt/home-server/cold-tier.py --cold photos/big-video.mp4   # hot -> cold
   sudo -E python3 /opt/home-server/cold-tier.py --hot  photos/big-video.mp4   # cold -> hot
   ```
   Manual redirect is bash-only (no UI button yet); the scheduled job covers
   the automatic path. Note the mover's run is also the move-back latency:
   a cold file requested just after a cycle waits up to ~15 minutes.

### Updating

```powershell
.\build.ps1 -SkipTests   # after go test has passed once
scp dist\home-server-linux-386 <user>@<laptop-ip>:/tmp/home-server
```
```bash
rc-service home-server stop
install -m 0755 /tmp/home-server /opt/home-server/home-server
rc-service home-server start
```

---

## Roles & permissions (defaults; editable in Admin → Roles)

| Permission | Admin | Editor | Viewer |
|---|---|---|---|
| `files.browse`, `files.download`, `files.pin` | ✓ | ✓ | ✓ |
| `files.upload`, `files.create_folder`, `files.rename`, `files.move` | ✓ | ✓ | – |
| `files.delete` (to trash), `files.restore` | ✓ | ✓ | – |
| `files.permanent_delete` (purge trash) | ✓ | – | – |
| `files.view_others_personal` | ✓ | – | – |
| `links.manage` | ✓ | – | – |
| `users.manage` | ✓ | – | – |
| `roles.manage` | ✓ | – | – |
| `audit.view` | ✓ | – | – |

Per-user **extra/deny overrides** are set in Admin → Users → Permissions.
Personal folders (`personal/<username>/`) are visible only to their owner and
holders of `files.view_others_personal`.

**CLI (bootstrap/recovery only):** `create-user`, `set-password`, `set-role`,
`disable-user`, `enable-user`, `list-users`. The same last-admin safeguard
applies — if the state is ever broken, `set-role <user> admin` on an SSH
console is the recovery path. Stop the service before CLI writes.

## Caching

- Portal CSS/JS: `Cache-Control: private, no-cache` (tiny LAN files,
  revalidate every load); login page `no-cache`. A UI version — hash of the
  embedded assets **plus** the UI-driving data (links incl. visibility,
  Wi-Fi SSID/security, role matrix; Wi-Fi password excluded) — is served at
  `GET /api/ui-version` and embedded in the served HTML; `app.js` polls it
  every 30s and hard-reloads any open client when it changes, so deploys
  and admin data changes (e.g. flipping a link to admin-only) push a hard
  refresh to all connected devices within ~30s. Asset URLs also carry
  `?v=<version>` as a belt-and-braces cache buster.
- Photo thumbnails + previews: generated once (one at a time, ~320px / ~1280px
  JPEG) under `<storage>/thumbs/`, served immutable, LRU-pruned at
  `HOME_THUMB_CACHE_MB`. Legacy `<data>/thumbs/` caches migrate automatically
  on startup. Newly uploaded images pre-generate thumb + 1280px preview in
  the background, and opening a folder pre-generates previews for its images
  (capped), so the preview modal opens instantly — it also shows the cached
  320px thumb immediately while the 1280px swap is in flight. Delete the
  directory anytime to rebuild.
- Favorites + Recently-viewed shelves on the home screen are served from that
  cache. Videos are streamed originals (HTTP Range) — **no transcoding** on
  this CPU. `.webp` previews serve the original file (Go stdlib has no webp
  decoder).
- Ecosystem tile logo/status: status ping result cached 10 s. The live
  Command Center app is **not** copied or proxied.

## Disk & health notes

- Uploads are refused when free space drops below 1 GB or 5% of the disk;
  the portal storage bar warns from 85%.
- Check drive health weekly: `sudo smartctl -H /dev/sda` (adjust device).
  **This is your only copy** — if SMART starts failing, copy the collection
  off the laptop (from the main PC over the LAN) before it dies.
- Trash lives under `<data>/trash/` until purged by an admin.
- Server monitor: the Overview shows live RAM (from `/proc/meminfo`), CPU %
  (delta of `/proc/stat`), network down/up Mbps (delta of `/proc/net/dev`,
  loopback excluded), uptime, and the recent audit log (`audit.view` only),
  refreshed every 2s while the Overview is visible. Stats are included in
  `GET /api/status` under `stats`; on non-Linux they report unavailable.
  The Server + Recent activity cards are **admin-only by default**; an admin
  can flip the "Show to everyone" toggle in the Server card (persisted in
  `sys-visibility.json`, `PUT /api/settings/sys-visibility`,
  `settings.manage`) to also show them to all users. Network shows
  "↓ down · ↑ up" on one line; Recent activity pages 5 entries per page.
  Uploads show live speed + ETA from XHR progress; file cards show an
  estimated download time from the last observed bandwidth. Minimising the
  browser / locking the phone does not pause uploads or downloads — only
  non-essential polling pauses, and the ui-version hard-reload is deferred
  while a transfer is active.

## Troubleshooting

- **Page not loading from phone:** same Wi-Fi? `<laptop-ip>:8080` reachable
  (`ping`, then try the IP instead of `home-server.local` — mDNS range).
  `rc-service home-server status` for crashes; `ss -ltnp | grep 8080`.
- **Ecosystem tile shows Offline:** main PC on, dashboard running on :3000,
  and `HOME_ECO_URL` (or the tile URL edited in the UI) points at it.
  Quick check from the laptop: `curl http://<main-pc>:3000/api/health`.
- **Locked out / lost admin:** SSH in, `rc-service home-server stop`,
  `home-server set-role <user> admin` (see CLI above), start again.
  Password rules still apply (min 6, digit, one of `!@#$%^&*`).
- **Slow first photo preview:** expected — the Centrino decodes one JPEG at a
  time (large images > 40 MP are skipped with "Preview unavailable").

## Detailed guide (PDF)

See [`docs/Home-Server-Guide.pdf`](docs/Home-Server-Guide.pdf) —
25-page illustrated guide: real UI screenshots (phone/tablet/desktop,
day/night) for every module, system + micro-architecture and data-flow
diagrams, and the security model.

## Staging (build + test locally before going live)

From `home-server\`:

```powershell
.\staging.ps1            # go vet + go test, build windows binary, seed test users, start staging
.\staging.ps1 -Smoke     # after start: health/login/status/roles/assets checks
.\staging.ps1 -Status    # is staging running?
.\staging.ps1 -Stop      # stop staging
```

Staging runs on **this PC** at `http://127.0.0.1:8081` (LAN:
`http://192.168.10.8:8081`) with fully isolated state in
`home-server\staging\data` + `staging\storage` (gitignored) — it never
touches Centrino (`192.168.10.9:8080`) or the local demo `data\`.
Seeded logins (local only): `stageadmin`/`StageAdmin1!` (admin),
`stageowner`/`StageOwner1!` (owner), `stagefamily`/`StageFamily1!` (family).
Workflow for every change: build + test in staging first, smoke-test there,
**then** deploy the linux/386 binary to Centrino.

## Tests

- Go: `go test ./...` — scrypt vectors (RFC 7914 + Node defaults), auth gate,
  role matrix, must-change flow, last-admin safeguard, session revocation on
  disable/reset, personal-folder ACLs, trash/restore/purge, thumbnails +
  Range content, links/status, lockout, user deletion archiving.
- Playwright (optional, against a running server):
  `tests/web-functional/home-server.spec.ts` — set `HOME_SERVER_URL`,
  `HOME_ADMIN_USER`, `HOME_ADMIN_PASSWORD`; skipped when unset.

## Android update bridge (Centrino)

The server hosts the latest Android APK at GET /api/app/latest.apk with metadata (ersionCode, ersionName, notes, orce) from GET /api/app/update, read from <DATA_DIR>/appupdate/latest.apk + update.json. Publishing a release: copy home-server-vX.Y.Z.apk over ppupdate/latest.apk and update update.json (keep orce: false for optional updates). The app checks on launch/resume and prompts with Later/corner-close to postpone. Device-token fingerprint unlock: password login with X-Device-Enroll: 1 returns a per-device token (hashed at rest, bound to session version); after a local biometric prompt the app exchanges it at POST /api/auth/device-login — logout does not revoke it, password change does.
