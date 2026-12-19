package main

// Home Server — private LAN website for the old Centrino laptop.
// Single static binary (linux/386 target), stdlib only.
//
//   home-server                       serve (HOME_ADDR, default 0.0.0.0:8080)
//   home-server create-user <name> [--role admin|owner|family]
//   home-server set-password <name>
//   home-server set-role <name> <role>
//   home-server disable-user|enable-user <name>
//   home-server list-users
//
// Passwords for CLI come from HOME_USER_PASSWORD when set, otherwise a
// stdin prompt (visible echo — prefer the env var over SSH).

import (
	"bufio"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

//go:embed public
var publicFS embed.FS

// UI version: hash of the embedded UI assets PLUS the dynamic data that
// drives what the UI shows (links+visibility, Wi-Fi SSID/security, role
// permission matrix). Changes automatically on every deploy AND on every
// admin data change, so open clients detect it via GET /api/ui-version
// (polled by app.js every 30s) and hard-reload — no manual version bumps,
// no stale-cache support calls. index/login HTML embed the combined hash
// (substituted at serve time), so the client's baseline matches the poll.
const uiVersionPlaceholder = "__HOME_UI_VERSION__"

var assetVersion = computeAssetVersion()

func computeAssetVersion() string {
	h := sha256.New()
	for _, name := range []string{
		"index.html", "login.html", "app.js",
		"styles-day.css", "styles-night.css", "login-day.css", "login-night.css",
	} {
		b, err := fs.ReadFile(publicFS, "public/"+name)
		if err != nil {
			continue
		}
		h.Write([]byte(name))
		h.Write(b)
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

// uiVersionNow combines the asset hash with the UI-driving data stores.
// The Wi-Fi password is deliberately excluded (secret; the QR endpoint is
// already cache-busted per render). Load errors degrade to the asset hash
// so a corrupt store never breaks the poller.
func (a *App) uiVersionNow() string {
	h := sha256.New()
	h.Write([]byte(assetVersion))
	if links, err := a.loadLinks(); err == nil {
		if b, err := json.Marshal(links); err == nil {
			h.Write(b)
		}
	}
	if s, err := a.loadWifiSettings(); err == nil {
		b, _ := json.Marshal(struct {
			SSID     string
			Security string
		}{s.SSID, s.Security})
		h.Write(b)
	}
	if roles, err := a.loadRoles(); err == nil {
		if b, err := json.Marshal(roles); err == nil {
			h.Write(b)
		}
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

type Config struct {
	Addr            string
	DataDir         string
	StorageDir      string
	ColdDir         string // mount of the main-PC cold share ("" = tiering off)
	EcoURL          string
	ThumbCacheBytes int64
	TLSCert         string // HOME_TLS_CERT: serve HTTPS when both cert+key are set
	TLSKey          string // HOME_TLS_KEY
	RedirectAddr    string // HOME_HTTP_ADDR: optional HTTP listener that 301-redirects to HTTPS
}

type App struct {
	cfg            Config
	secret         string
	mu             sync.Mutex // users/roles/trash/meta mutations
	auditMu        sync.Mutex
	thumbMu        sync.Mutex // guards thumbInflight only (not generation)
	thumbSem       chan struct{}
	thumbInflight  map[string]*thumbCall
	thumbLastPrune atomic.Int64 // atomic unixnano; prune throttle
	fsMu           sync.Mutex // filesystem check+rename critical sections

	attempts map[string]*attemptRec
	loginSem chan struct{} // bounds concurrent scrypt verifications (1-core)

	revokeMu sync.Mutex
	revoked  map[string]int64 // sha256(token) -> exp unix; logout denylist

	cacheMu         sync.RWMutex
	usersSnap       *UsersStore
	usersSnapStamp  fileStamp
	rolesSnap       *RolesStore
	rolesSnapStamp  fileStamp
	metaSnap        *userMeta
	metaSnapStamp   fileStamp
	storageRootEval string

	ecoMu      sync.Mutex
	ecoCache   *ecoStatus
	ecoCacheAt time.Time

	accessMu        sync.Mutex
	accessFiles     map[string]int64
	accessCold      map[string]int64
	accessLastFlush time.Time

	startedAt        time.Time
	statsMu          sync.Mutex
	prevCPU          []uint64
	prevNet          [2]uint64
	prevStatsAt      time.Time
	statsHasPrev     bool
	previewDemandGen atomic.Uint64 // atomic: bumped on on-demand preview requests
}

func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "home-server: "+format+"\n", args...)
}

func configFromEnv() Config {
	dataDir := envOr("HOME_DATA_DIR", "data")
	storage := envOr("HOME_STORAGE_DIR", filepath.Join(dataDir, "storage"))
	thumbMB := 2048
	if v := os.Getenv("HOME_THUMB_CACHE_MB"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			thumbMB = n
		}
	}
	return Config{
		Addr:            envOr("HOME_ADDR", "0.0.0.0:8080"),
		DataDir:         dataDir,
		StorageDir:      storage,
		ColdDir:         strings.TrimSpace(os.Getenv("HOME_COLD_DIR")),
		EcoURL:          strings.TrimRight(envOr("HOME_ECO_URL", "http://127.0.0.1:3000"), "/"),
		ThumbCacheBytes: int64(thumbMB) * 1024 * 1024,
		TLSCert:         strings.TrimSpace(os.Getenv("HOME_TLS_CERT")),
		TLSKey:          strings.TrimSpace(os.Getenv("HOME_TLS_KEY")),
		RedirectAddr:    strings.TrimSpace(os.Getenv("HOME_HTTP_ADDR")),
	}
}

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func NewApp(cfg Config) (*App, error) {
	a := &App{cfg: cfg, startedAt: time.Now(), attempts: map[string]*attemptRec{}, loginSem: make(chan struct{}, 2), revoked: map[string]int64{}, thumbSem: make(chan struct{}, 2), thumbInflight: map[string]*thumbCall{}}
	for _, d := range []string{
		a.authDir(),
		filepath.Join(cfg.DataDir, "trash"),
		a.thumbDir(),
		cfg.StorageDir,
	} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			return nil, err
		}
	}
	for _, area := range areaNames {
		if err := os.MkdirAll(filepath.Join(cfg.StorageDir, area), 0o750); err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(filepath.Join(cfg.StorageDir, "personal"), 0o750); err != nil {
		return nil, err
	}
	secret, err := a.loadSecret()
	if err != nil {
		return nil, err
	}
	a.secret = secret
	// Seed roles.json on first run.
	if _, err := os.Stat(filepath.Join(a.authDir(), "roles.json")); os.IsNotExist(err) {
		if err := a.saveRoles(defaultRoles()); err != nil {
			return nil, err
		}
	}
	a.seedLinks()
	if eval, err := filepath.EvalSymlinks(cfg.StorageDir); err == nil {
		a.storageRootEval = eval
	} else if abs, aerr := filepath.Abs(cfg.StorageDir); aerr == nil {
		a.storageRootEval = abs
	} else {
		a.storageRootEval = cfg.StorageDir
	}
	a.sweepOrphanTemps()
	a.migrateLegacyTrash()
	a.migrateThumbCache()
	if !sameDevice(cfg.DataDir, cfg.StorageDir) {
		logf("WARNING: data dir (%s) and storage dir (%s) are on different devices; keep an eye on free space in both", cfg.DataDir, cfg.StorageDir)
	}
	if store, err := a.loadUsers(); err == nil {
		for _, u := range store.Users {
			_ = os.MkdirAll(filepath.Join(cfg.StorageDir, "personal", u.Username), 0o750)
		}
	}
	a.initAccess()
	return a, nil
}

/* ------------------------------------------------------------ routing */

// securityHeaders sets baseline browser hardening headers on every
// response (ported from the p6 security pass). HSTS only over real
// HTTPS (direct TLS or trusted-proxy), never on plain HTTP.
func (a *App) securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
		h.Set("X-Frame-Options", "DENY")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		if r.TLS != nil || (os.Getenv("HOME_TRUST_PROXY") == "1" && r.Header.Get("X-Forwarded-Proto") == "https") {
			h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		}
		next.ServeHTTP(w, r)
	})
}

func (a *App) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true, "app": "home-server", "version": "0.1.0"})
	})
	mux.HandleFunc("GET /api/ui-version", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"version": a.uiVersionNow()})
	})
	// Centrino update bridge for the Android app (see appupdate.go).
	mux.HandleFunc("GET /api/app/update", a.handleAppUpdate)
	mux.HandleFunc("GET /api/app/latest.apk", a.handleAppLatestApk)
	mux.HandleFunc("POST /api/auth/login", a.handleLogin)
	mux.HandleFunc("POST /api/auth/logout", a.handleLogout)
	mux.HandleFunc("POST /api/auth/device-login", a.handleDeviceLogin)
	mux.HandleFunc("GET /api/auth/me", a.handleMe)
	mux.HandleFunc("POST /api/auth/change-password", a.handleChangePassword)

	mux.HandleFunc("GET /api/status", a.handleStatus)
	mux.HandleFunc("GET /api/settings/sys-visibility", a.handleGetSysVisibility)
	mux.HandleFunc("PUT /api/settings/sys-visibility", a.handlePutSysVisibility)
	mux.HandleFunc("GET /api/settings/wifi", a.handleGetWifi)
	mux.HandleFunc("PUT /api/settings/wifi", a.handlePutWifi)
	mux.HandleFunc("GET /api/settings/wifi-qr.png", a.handleWifiQR)
	mux.HandleFunc("GET /api/notifications", a.handleListNotifications)
	mux.HandleFunc("POST /api/notifications/{id}/read", a.handleMarkNotificationRead)
	mux.HandleFunc("POST /api/notifications/read-all", a.handleMarkAllNotificationsRead)
	mux.HandleFunc("GET /api/admin/notifications", a.handleAdminListNotifications)
	mux.HandleFunc("POST /api/admin/notifications", a.handleCreateNotification)
	mux.HandleFunc("DELETE /api/admin/notifications/{id}", a.handleDeleteNotification)
	mux.HandleFunc("GET /api/notes", a.handleListNotes)
	mux.HandleFunc("POST /api/notes", a.handleCreateNote)
	mux.HandleFunc("PUT /api/notes/{id}", a.handleUpdateNote)
	mux.HandleFunc("DELETE /api/notes/{id}", a.handleDeleteNote)
	mux.HandleFunc("GET /api/links", a.handleListLinks)
	mux.HandleFunc("POST /api/links", a.handleCreateLink)
	mux.HandleFunc("PUT /api/links/{id}", a.handleUpdateLink)
	mux.HandleFunc("DELETE /api/links/{id}", a.handleDeleteLink)

	mux.HandleFunc("GET /api/admin/users", a.handleListUsers)
	mux.HandleFunc("POST /api/admin/users", a.handleCreateUser)
	mux.HandleFunc("PUT /api/admin/users/{username}", a.handleUpdateUser)
	mux.HandleFunc("POST /api/admin/users/{username}/reset-password", a.handleResetUserPassword)
	mux.HandleFunc("DELETE /api/admin/users/{username}", a.handleDeleteUser)
	mux.HandleFunc("GET /api/admin/roles", a.handleGetRoles)
	mux.HandleFunc("PUT /api/admin/roles", a.handleUpdateRoles)
	mux.HandleFunc("POST /api/admin/roles/reset", a.handleResetRoles)
	mux.HandleFunc("GET /api/admin/audit", a.handleAudit)

	mux.HandleFunc("GET /api/files", a.handleListFiles)
	mux.HandleFunc("POST /api/files/folder", a.handleCreateFolder)
	mux.HandleFunc("POST /api/files/upload", a.handleUpload)
	mux.HandleFunc("POST /api/files/rename", a.handleRename)
	mux.HandleFunc("POST /api/files/move", a.handleMove)
	mux.HandleFunc("GET /api/files/content", a.handleContent)
	mux.HandleFunc("GET /api/files/thumb", a.handleThumb)
	mux.HandleFunc("POST /api/files/trash", a.handleTrashCreate)
	mux.HandleFunc("GET /api/files/trash", a.handleTrashList)
	mux.HandleFunc("POST /api/files/trash/restore", a.handleTrashRestore)
	mux.HandleFunc("DELETE /api/files/trash/{id}", a.handleTrashPurge)
	mux.HandleFunc("POST /api/files/download-zip", a.handleDownloadZip)
	mux.HandleFunc("GET /api/files/upload-sessions", a.handleListUploadSessions)
	mux.HandleFunc("POST /api/files/upload-session", a.handleCreateUploadSession)
	mux.HandleFunc("GET /api/files/upload-session/{id}", a.handleGetUploadSession)
	mux.HandleFunc("POST /api/files/upload-session/{id}/complete", a.handleCompleteUploadSessionFile)
	mux.HandleFunc("DELETE /api/files/upload-session/{id}", a.handleDeleteUploadSession)
	mux.HandleFunc("POST /api/files/pin", a.handlePin)
	mux.HandleFunc("GET /api/files/pinned", a.handlePinned)

	mux.HandleFunc("/", a.handleStatic)
	return a.securityHeaders(a.gate(mux))
}

var publicStaticPaths = map[string]bool{
	"/login.html": true, "/login.css": true, "/styles.css": true, "/favicon.ico": true,
	"/login-day.css": true, "/login-night.css": true,
	"/styles-day.css": true, "/styles-night.css": true,
}

var mustChangeAllowedPaths = map[string]bool{
	// /app.js MUST stay allowed: without it the SPA never loads and a
	// temp-password user can never reach the change-password screen.
	"/": true, "/index.html": true, "/app.js": true, "/api/auth/me": true,
	"/api/auth/logout": true, "/api/auth/change-password": true, "/api/ui-version": true,
	"/api/auth/device-login": true,
	"/api/app/update":        true, "/api/app/latest.apk": true,
}

func sanitizeNext(raw string) string {
	if raw == "" {
		return "/"
	}
	v := raw
	if decoded, err := strings.ReplaceAll(raw, "%2f", "/"), error(nil); err == nil {
		v = decoded
	}
	// light URL decoding mirroring the Node implementation's intent
	if strings.Contains(v, "%") {
		var b strings.Builder
		for i := 0; i < len(v); i++ {
			if v[i] == '%' && i+2 < len(v) {
				if n, err := strconv.ParseUint(v[i+1:i+3], 16, 8); err == nil {
					b.WriteByte(byte(n))
					i += 2
					continue
				}
			}
			b.WriteByte(v[i])
		}
		v = b.String()
	}
	if !strings.HasPrefix(v, "/") || strings.HasPrefix(v, "//") || strings.HasPrefix(v, "/\\") {
		return "/"
	}
	if strings.ContainsAny(v, "\r\n\t ") {
		return "/"
	}
	if strings.HasPrefix(v, "/login") {
		return "/"
	}
	if len(v) > 512 {
		return "/"
	}
	return v
}

func isBrowserHTML(r *http.Request) bool {
	return r.Method == http.MethodGet && strings.Contains(r.Header.Get("Accept"), "text/html")
}

func (a *App) gate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if publicStaticPaths[path] || path == "/api/health" || path == "/api/auth/login" || path == "/api/auth/device-login" {
			next.ServeHTTP(w, r)
			return
		}
		user, roles, _ := a.resolveSession(r)
		if user == nil {
			if path == "/api/auth/logout" || path == "/api/auth/me" {
				next.ServeHTTP(w, r)
				return
			}
			if strings.HasPrefix(path, "/api/") || !isBrowserHTML(r) {
				writeJSON(w, 401, map[string]any{"error": "Authentication required.", "code": "AUTH_REQUIRED"})
				return
			}
			nextURL := sanitizeNext(r.URL.RequestURI())
			http.Redirect(w, r, "/login.html?next="+escapeNext(nextURL), http.StatusFound)
			return
		}
		ctx := context.WithValue(r.Context(), userCtx, user)
		ctx = context.WithValue(ctx, rolesCtx, roles)
		r = r.WithContext(ctx)
		if user.MustChangePassword && !mustChangeAllowedPaths[path] && !publicStaticPaths[path] {
			writeJSON(w, 403, map[string]any{"error": "You must change your password first.", "code": "PASSWORD_CHANGE_REQUIRED"})
			return
		}
		if !isSafeMethod(r.Method) && r.Header.Get("X-Home-App") != "1" {
			writeJSON(w, 403, map[string]any{"error": "Cross-site request rejected.", "code": "CSRF_REJECTED"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func isSafeMethod(m string) bool {
	return m == http.MethodGet || m == http.MethodHead || m == http.MethodOptions
}

func escapeNext(s string) string {
	r := strings.NewReplacer("%", "%25", "&", "%26", "?", "%3F", "#", "%23", " ", "%20")
	return r.Replace(s)
}

func (a *App) handleStatic(w http.ResponseWriter, r *http.Request) {
	name := "index.html"
	switch r.URL.Path {
	case "/", "/index.html":
		name = "index.html"
	case "/login.html", "/app.js",
		"/login-day.css", "/login-night.css",
		"/styles-day.css", "/styles-night.css":
		name = strings.TrimPrefix(r.URL.Path, "/")
	case "/login.css": // legacy alias → day (neo-brutalist) login theme
		name = "login-day.css"
	case "/styles.css": // legacy alias → day (neo-brutalist) theme
		name = "styles-day.css"
	default:
		http.NotFound(w, r)
		return
	}
	b, err := fs.ReadFile(publicFS, "public/"+name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	ctype := mime.TypeByExtension(filepath.Ext(name))
	if ctype == "" {
		ctype = "application/octet-stream"
	}
	version := a.uiVersionNow()
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("X-Home-UI-Version", version)
	if strings.HasSuffix(name, ".css") || strings.HasSuffix(name, ".js") {
		// Revalidate every load: asset URLs also carry ?v=<uiVersion>, but
		// no-cache guarantees a hard reload after a deploy never serves a
		// stale shell (files are tiny; this is a LAN app).
		w.Header().Set("Cache-Control", "private, no-cache")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
		b = []byte(strings.ReplaceAll(string(b), uiVersionPlaceholder, version))
	}
	_, _ = w.Write(b)
}

/* ------------------------------------------------------------ CLI */

func readPasswordCLI() (string, error) {
	if v := os.Getenv("HOME_USER_PASSWORD"); v != "" {
		return v, nil
	}
	fmt.Fprint(os.Stderr, "Password (echo visible; prefer HOME_USER_PASSWORD env): ")
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	fmt.Fprintln(os.Stderr)
	return strings.TrimRight(line, "\r\n"), err
}

func runCLI(app *App, args []string) int {
	if len(args) == 0 {
		return -1
	}
	cmd := args[0]
	fail := func(err error) int {
		fmt.Fprintln(os.Stderr, "error:", err)
		return 1
	}
	switch cmd {
	case "list-users":
		store, err := app.loadUsers()
		if err != nil {
			return fail(err)
		}
		if len(store.Users) == 0 {
			fmt.Println("(no users)")
		}
		for _, u := range store.Users {
			fmt.Printf("%s\t%s\t%s\n", u.Username, u.Role, map[bool]string{true: "disabled", false: "active"}[u.Disabled])
		}
		return 0
	case "create-user":
		if len(args) < 2 {
			fmt.Fprintln(os.Stderr, "usage: home-server create-user <username> [--role admin|owner|family]")
			return 1
		}
		role := "owner"
		for i := 2; i < len(args); i++ {
			if args[i] == "--role" && i+1 < len(args) {
				role = args[i+1]
				i++
			}
		}
		pw, err := readPasswordCLI()
		if err != nil {
			return fail(err)
		}
		mustChange := false
		if os.Getenv("HOME_USER_PASSWORD") != "" && role != "admin" {
			mustChange = false // CLI-created accounts are operator-set; admin first seed stays usable
		}
		u, err := app.createUser("cli", args[1], pw, role, nil, nil, 0, mustChange)
		if err != nil {
			return fail(err)
		}
		fmt.Printf("Created user %q with role %s\n", u.Username, u.Role)
		return 0
	case "set-password":
		if len(args) < 2 {
			fmt.Fprintln(os.Stderr, "usage: home-server set-password <username>")
			return 1
		}
		pw, err := readPasswordCLI()
		if err != nil {
			return fail(err)
		}
		if _, err := app.setUserPassword("cli", args[1], pw, false, true); err != nil {
			return fail(err)
		}
		fmt.Printf("Password updated for %q; existing sessions revoked\n", args[1])
		return 0
	case "set-role", "disable-user", "enable-user":
		if len(args) < 2 {
			fmt.Fprintln(os.Stderr, "usage: home-server "+cmd+" <username> [role]")
			return 1
		}
		app.mu.Lock()
		defer app.mu.Unlock()
		store, err := app.loadUsers()
		if err != nil {
			return fail(err)
		}
		u := findUser(store, args[1])
		if u == nil {
			return fail(fmt.Errorf("user not found"))
		}
		switch cmd {
		case "set-role":
			if len(args) < 3 || !knownRole(args[2]) {
				return fail(fmt.Errorf("usage: home-server set-role <username> <admin|editor|viewer>"))
			}
			u.Role = normalizeRole(args[2])
		case "disable-user":
			u.Disabled = true
			u.SessionVersion++
		case "enable-user":
			u.Disabled = false
		}
		u.UpdatedAt = nowStr()
		roles, err := app.loadRoles()
		if err != nil {
			return fail(err)
		}
		if len(store.Users) > 0 && !protectedAdminExists(store.Users, roles) {
			// Allow pure bootstrap states with no users at all; otherwise the
			// safeguard applies exactly as in the UI. A pre-existing broken
			// state (no protected admin) is reported but CLI recovery via
			// set-role to admin is the fix, so check the candidate result:
			return fail(errLastAdmin)
		}
		if err := app.saveUsers(store); err != nil {
			return fail(err)
		}
		app.appendAudit("cli", strings.ToUpper(strings.ReplaceAll(cmd, "-", "_")), args[1], "")
		fmt.Printf("%s applied to %q\n", cmd, args[1])
		return 0
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n", cmd)
		return 1
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, `Home Server (LAN)
  home-server                          serve HTTP (HOME_ADDR, default 0.0.0.0:8080)
  home-server create-user <name> [--role admin|owner|family]
  home-server set-password <name>      (HOME_USER_PASSWORD env or stdin prompt)
  home-server set-role <name> <role>
  home-server disable-user|enable-user <name>
  home-server list-users
Env: HOME_DATA_DIR, HOME_STORAGE_DIR, HOME_COLD_DIR, HOME_ECO_URL, HOME_THUMB_CACHE_MB`)
}

// tlsRedirectHandler 301-redirects plain HTTP to the HTTPS listener.
// tlsAddr is cfg.Addr (e.g. 0.0.0.0:8443); its port is preserved in the
// redirect target unless it is 443.
func tlsRedirectHandler(tlsAddr string) http.Handler {
	_, tlsPort, err := net.SplitHostPort(tlsAddr)
	if err != nil || tlsPort == "" {
		tlsPort = "443"
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, herr := net.SplitHostPort(host); herr == nil {
			host = h
		}
		dest := "https://" + host
		if tlsPort != "443" {
			dest += ":" + tlsPort
		}
		dest += r.URL.RequestURI()
		http.Redirect(w, r, dest, http.StatusMovedPermanently)
	})
}

func main() {
	cfg := configFromEnv()
	app, err := NewApp(cfg)
	if err != nil {
		fmt.Fprintln(os.Stderr, "startup failed:", err)
		os.Exit(1)
	}
	args := os.Args[1:]
	if len(args) > 0 {
		switch args[0] {
		case "serve", "--serve":
			// fall through to server
		case "create-user", "set-password", "set-role", "disable-user", "enable-user", "list-users":
			os.Exit(runCLI(app, args))
		case "-h", "--help", "help":
			usage()
			return
		default:
			usage()
			os.Exit(1)
		}
	}
	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           app.routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	scheme := "http"
	useTLS := cfg.TLSCert != "" || cfg.TLSKey != ""
	if useTLS && (cfg.TLSCert == "" || cfg.TLSKey == "") {
		fmt.Fprintln(os.Stderr, "startup failed: HOME_TLS_CERT and HOME_TLS_KEY must both be set (or neither)")
		os.Exit(1)
	}
	if useTLS {
		scheme = "https"
		if cfg.RedirectAddr != "" {
			redir := &http.Server{
				Addr:              cfg.RedirectAddr,
				Handler:           tlsRedirectHandler(cfg.Addr),
				ReadHeaderTimeout: 10 * time.Second,
			}
			go func() {
				if err := redir.ListenAndServe(); err != nil {
					fmt.Fprintf(os.Stderr, "home-server: http->https redirect listener stopped: %v\n", err)
				}
			}()
			fmt.Printf("home-server http->https redirect on %s\n", cfg.RedirectAddr)
		}
	}
	fmt.Printf("home-server listening on %s://%s (data=%s storage=%s ecosystem=%s)\n", scheme, cfg.Addr, cfg.DataDir, cfg.StorageDir, cfg.EcoURL)
	var serveErr error
	if useTLS {
		serveErr = srv.ListenAndServeTLS(cfg.TLSCert, cfg.TLSKey)
	} else {
		serveErr = srv.ListenAndServe()
	}
	if serveErr != nil {
		fmt.Fprintln(os.Stderr, "server stopped:", serveErr)
		os.Exit(1)
	}
}
