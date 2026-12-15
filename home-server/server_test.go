package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type testEnv struct {
	app    *App
	srv    *httptest.Server
	client *http.Client
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	root := t.TempDir()
	cfg := Config{
		Addr:            "127.0.0.1:0",
		DataDir:         filepath.Join(root, "data"),
		StorageDir:      filepath.Join(root, "storage"),
		EcoURL:          "http://127.0.0.1:1", // closed port: ecosystem offline
		ThumbCacheBytes: 1 << 20,
	}
	app, err := NewApp(cfg)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(app.routes())
	t.Cleanup(srv.Close)
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	_ = noRedirect
	return &testEnv{app: app, srv: srv, client: srv.Client()}
}

func (e *testEnv) seed(t *testing.T, username, role, password string, mustChange bool) {
	t.Helper()
	if _, err := e.app.createUser("test", username, password, role, nil, nil, 0, mustChange); err != nil {
		t.Fatalf("seed %s: %v", username, err)
	}
}

type resp struct {
	status int
	body   map[string]any
	header http.Header
	raw    []byte
}

func (e *testEnv) req(t *testing.T, method, path string, body any, cookie string) resp {
	t.Helper()
	var reader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	}
	r, err := http.NewRequest(method, e.srv.URL+path, reader)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	r.Header.Set("X-Home-App", "1")
	if cookie != "" {
		r.Header.Set("Cookie", cookie)
	}
	hresp, err := e.client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer hresp.Body.Close()
	raw, _ := io.ReadAll(hresp.Body)
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	return resp{status: hresp.StatusCode, body: m, header: hresp.Header, raw: raw}
}

func (e *testEnv) login(t *testing.T, username, password string) (string, resp) {
	t.Helper()
	r := e.req(t, "POST", "/api/auth/login", map[string]any{"username": username, "password": password}, "")
	if r.status != 200 {
		return "", r
	}
	sc := r.header.Get("Set-Cookie")
	cookie := strings.Split(sc, ";")[0]
	if !strings.Contains(sc, "HttpOnly") {
		t.Fatalf("session cookie must be HttpOnly, got %q", sc)
	}
	return cookie, r
}

func (e *testEnv) mustLogin(t *testing.T, username, password string) string {
	t.Helper()
	c, r := e.login(t, username, password)
	if c == "" {
		t.Fatalf("login %s failed: %d %s", username, r.status, r.raw)
	}
	return c
}

func (e *testEnv) upload(t *testing.T, cookie, destDir, filename, content string) resp {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if err := mw.WriteField("path", destDir); err != nil {
		t.Fatal(err)
	}
	fw, err := mw.CreateFormFile("file", filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(fw, content); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	r, err := http.NewRequest("POST", e.srv.URL+"/api/files/upload", &buf)
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Content-Type", mw.FormDataContentType())
	r.Header.Set("X-Home-App", "1")
	r.Header.Set("Cookie", cookie)
	hresp, err := e.client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer hresp.Body.Close()
	raw, _ := io.ReadAll(hresp.Body)
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	return resp{status: hresp.StatusCode, body: m, header: hresp.Header, raw: raw}
}

func bodyStr(r resp, key string) string {
	s, _ := r.body[key].(string)
	return s
}

func entries(res resp) []any {
	e, _ := res.body["entries"].([]any)
	return e
}

func TestGateAndLogin(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)

	r := e.req(t, "GET", "/api/files", nil, "")
	if r.status != 401 || bodyStr(r, "code") != "AUTH_REQUIRED" {
		t.Fatalf("unauth API must be 401 AUTH_REQUIRED, got %d %s", r.status, r.raw)
	}
	r = e.req(t, "GET", "/api/auth/me", nil, "")
	if r.status != 401 {
		t.Fatalf("me without cookie must be 401, got %d", r.status)
	}
	// wrong-case password fails (case-sensitive)
	if _, lr := e.login(t, "admin1", "admin1!"); lr.status != 401 {
		t.Fatalf("wrong-case password must fail, got %d", lr.status)
	}
	cookie := e.mustLogin(t, "admin1", "Admin1!")
	me := e.req(t, "GET", "/api/auth/me", nil, cookie)
	if me.status != 200 {
		t.Fatalf("me with cookie: %d %s", me.status, me.raw)
	}
	user, _ := me.body["user"].(map[string]any)
	perms, _ := user["permissions"].([]any)
	found := false
	for _, p := range perms {
		if p == "users.manage" {
			found = true
		}
	}
	if !found {
		t.Fatalf("admin must hold users.manage, perms=%v", perms)
	}
	out := e.req(t, "POST", "/api/auth/logout", map[string]any{}, cookie)
	if out.status != 200 {
		t.Fatalf("logout: %d", out.status)
	}
}

func TestRoleMatrixMustChangeAndFileCRUD(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	adminCookie := e.mustLogin(t, "admin1", "Admin1!")

	// Admin creates a viewer from the UI API with a temporary password.
	cr := e.req(t, "POST", "/api/admin/users", map[string]any{
		"username": "viewer1", "password": "Viewer1!", "role": "viewer",
	}, adminCookie)
	if cr.status != 201 {
		t.Fatalf("admin create viewer: %d %s", cr.status, cr.raw)
	}
	viewerCookie := e.mustLogin(t, "viewer1", "Viewer1!")
	me := e.req(t, "GET", "/api/auth/me", nil, viewerCookie)
	u, _ := me.body["user"].(map[string]any)
	if u["mustChangePassword"] != true {
		t.Fatalf("new UI user must have mustChangePassword=true: %s", me.raw)
	}
	blocked := e.req(t, "GET", "/api/files?path=shared", nil, viewerCookie)
	if blocked.status != 403 || bodyStr(blocked, "code") != "PASSWORD_CHANGE_REQUIRED" {
		t.Fatalf("must-change user must be blocked from files, got %d %s", blocked.status, blocked.raw)
	}
	ch := e.req(t, "POST", "/api/auth/change-password", map[string]any{
		"currentPassword": "Viewer1!", "newPassword": "Mine2@x",
	}, viewerCookie)
	if ch.status != 200 {
		t.Fatalf("change password: %d %s", ch.status, ch.raw)
	}
	viewerCookie = strings.Split(ch.header.Get("Set-Cookie"), ";")[0]

	// Viewer can browse but not upload, and cannot manage users.
	if r := e.req(t, "GET", "/api/files?path=shared", nil, viewerCookie); r.status != 200 {
		t.Fatalf("viewer browse: %d %s", r.status, r.raw)
	}
	if r := e.upload(t, viewerCookie, "shared", "nope.txt", "x"); r.status != 403 {
		t.Fatalf("viewer upload must be 403, got %d %s", r.status, r.raw)
	}
	if r := e.req(t, "GET", "/api/admin/users", nil, viewerCookie); r.status != 403 {
		t.Fatalf("viewer user management must be 403, got %d", r.status)
	}

	// Editor full file lifecycle: upload -> rename -> trash -> restore -> trash -> (admin purge)
	e.seed(t, "editor1", "editor", "Editor1!", false)
	editorCookie := e.mustLogin(t, "editor1", "Editor1!")
	up := e.upload(t, editorCookie, "shared", "hello.txt", "hello home")
	if up.status != 201 {
		t.Fatalf("editor upload: %d %s", up.status, up.raw)
	}
	if r := e.req(t, "POST", "/api/files/rename", map[string]any{"path": "shared/hello.txt", "newName": "renamed.txt"}, editorCookie); r.status != 200 {
		t.Fatalf("rename: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "POST", "/api/files/trash", map[string]any{"paths": []string{"shared/renamed.txt"}}, editorCookie); r.status != 200 {
		t.Fatalf("trash: %d %s", r.status, r.raw)
	}
	tr := e.req(t, "GET", "/api/files/trash", nil, editorCookie)
	items, _ := tr.body["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("trash must hold 1 item, got %s", tr.raw)
	}
	id, _ := items[0].(map[string]any)["id"].(string)
	if r := e.req(t, "POST", "/api/files/trash/restore", map[string]any{"id": id}, editorCookie); r.status != 200 {
		t.Fatalf("restore: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "POST", "/api/files/trash", map[string]any{"paths": []string{"shared/renamed.txt"}}, editorCookie); r.status != 200 {
		t.Fatalf("re-trash: %d", r.status)
	}
	tr = e.req(t, "GET", "/api/files/trash", nil, editorCookie)
	items, _ = tr.body["items"].([]any)
	id, _ = items[0].(map[string]any)["id"].(string)
	if r := e.req(t, "DELETE", "/api/files/trash/"+id, nil, editorCookie); r.status != 403 {
		t.Fatalf("editor permanent delete must be 403, got %d", r.status)
	}
	if r := e.req(t, "DELETE", "/api/files/trash/"+id, nil, adminCookie); r.status != 200 {
		t.Fatalf("admin purge: %d %s", r.status, r.raw)
	}
	if _, err := os.Stat(filepath.Join(e.app.cfg.StorageDir, "shared", "renamed.txt")); !os.IsNotExist(err) {
		t.Fatal("purged file must not exist on disk")
	}
}

func TestLastAdminSafeguardAndOverrides(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	adminCookie := e.mustLogin(t, "admin1", "Admin1!")

	// Editing the admin bundle to drop users.manage must be rejected.
	roles := e.req(t, "GET", "/api/admin/roles", nil, adminCookie)
	if roles.status != 200 {
		t.Fatalf("get roles: %d %s", roles.status, roles.raw)
	}
	raw := roles.body["roles"].(map[string]any)
	for name, def := range raw {
		m := def.(map[string]any)
		perms := m["permissions"].([]any)
		if name == "admin" {
			kept := []any{}
			for _, p := range perms {
				if p != "users.manage" {
					kept = append(kept, p)
				}
			}
			m["permissions"] = kept
		}
		raw[name] = m
	}
	put := e.req(t, "PUT", "/api/admin/roles", map[string]any{"roles": raw}, adminCookie)
	if put.status != 409 || bodyStr(put, "code") != "LAST_ADMIN_PROTECTED" {
		t.Fatalf("dropping users.manage from sole admin must be 409 LAST_ADMIN_PROTECTED, got %d %s", put.status, put.raw)
	}
	// Deny-overriding it away on the sole admin must also be rejected.
	deny := e.req(t, "PUT", "/api/admin/users/admin1", map[string]any{"denyPerms": []string{"users.manage"}}, adminCookie)
	if deny.status != 409 {
		t.Fatalf("deny override on sole admin must be 409, got %d %s", deny.status, deny.raw)
	}
	// Self-delete is blocked outright.
	if r := e.req(t, "DELETE", "/api/admin/users/admin1", nil, adminCookie); r.status != 400 {
		t.Fatalf("self-delete must be 400, got %d", r.status)
	}

	// Grant an editor users.manage: users page opens, roles page stays shut.
	e.seed(t, "editor1", "editor", "Editor1!", false)
	grant := e.req(t, "PUT", "/api/admin/users/editor1", map[string]any{"extraPerms": []string{"users.manage"}}, adminCookie)
	if grant.status != 200 {
		t.Fatalf("grant extra perm: %d %s", grant.status, grant.raw)
	}
	editorCookie := e.mustLogin(t, "editor1", "Editor1!")
	if r := e.req(t, "GET", "/api/admin/users", nil, editorCookie); r.status != 200 {
		t.Fatalf("editor with users.manage grant must list users, got %d", r.status)
	}
	if r := e.req(t, "GET", "/api/admin/roles", nil, editorCookie); r.status != 403 {
		t.Fatalf("editor without roles.manage must get 403 on roles, got %d", r.status)
	}
	// Super-user protection: admin accounts cannot be demoted, disabled or
	// deleted at all (even when another admin exists).
	e.seed(t, "admin2", "admin", "Admin2!", false)
	if r := e.req(t, "PUT", "/api/admin/users/admin2", map[string]any{"role": "editor"}, adminCookie); r.status != 403 || bodyStr(r, "code") != "ADMIN_PROTECTED" {
		t.Fatalf("demoting an admin must be 403 ADMIN_PROTECTED: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "PUT", "/api/admin/users/admin2", map[string]any{"disabled": true}, adminCookie); r.status != 403 || bodyStr(r, "code") != "ADMIN_PROTECTED" {
		t.Fatalf("disabling an admin must be 403 ADMIN_PROTECTED: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "DELETE", "/api/admin/users/admin2", nil, adminCookie); r.status != 403 || bodyStr(r, "code") != "ADMIN_PROTECTED" {
		t.Fatalf("deleting an admin must be 403 ADMIN_PROTECTED: %d %s", r.status, r.raw)
	}
}

func TestDisableAndResetRevokeSessions(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "editor1", "editor", "Editor1!", false)
	adminCookie := e.mustLogin(t, "admin1", "Admin1!")
	editorCookie := e.mustLogin(t, "editor1", "Editor1!")
	if r := e.req(t, "GET", "/api/files?path=shared", nil, editorCookie); r.status != 200 {
		t.Fatalf("editor session must work initially: %d", r.status)
	}
	if r := e.req(t, "PUT", "/api/admin/users/editor1", map[string]any{"disabled": true}, adminCookie); r.status != 200 {
		t.Fatalf("disable: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "GET", "/api/files?path=shared", nil, editorCookie); r.status != 401 {
		t.Fatalf("disabled user's live cookie must die immediately, got %d", r.status)
	}
	if r := e.req(t, "POST", "/api/admin/users/editor1/reset-password", map[string]any{"password": "Reset1!"}, adminCookie); r.status != 200 {
		t.Fatalf("reset: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "PUT", "/api/admin/users/editor1", map[string]any{"disabled": false}, adminCookie); r.status != 200 {
		t.Fatalf("re-enable: %d", r.status)
	}
	if r := e.req(t, "GET", "/api/files?path=shared", nil, editorCookie); r.status != 401 {
		t.Fatalf("pre-reset cookie must stay dead after re-enable, got %d", r.status)
	}
	if _, r := e.login(t, "editor1", "Reset1!"); r.status != 200 {
		t.Fatalf("login with reset temp password must work: %d", r.status)
	}
}

func TestPersonalFolderACL(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "alice1", "editor", "Alice1!", false)
	e.seed(t, "bob22", "editor", "Bob123!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	alice := e.mustLogin(t, "alice1", "Alice1!")
	bob := e.mustLogin(t, "bob22", "Bob123!")

	if r := e.upload(t, alice, "personal/alice1", "mine.txt", "secret"); r.status != 201 {
		t.Fatalf("alice upload to own personal: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "GET", "/api/files?path=personal/alice1", nil, bob); r.status != 403 {
		t.Fatalf("bob must not list alice's personal folder, got %d", r.status)
	}
	list := e.req(t, "GET", "/api/files?path=personal", nil, bob)
	for _, en := range entries(list) {
		m, _ := en.(map[string]any)
		if m["name"] == "alice1" {
			t.Fatal("bob's personal listing must not show alice1")
		}
	}
	if r := e.req(t, "GET", "/api/files?path=personal/alice1", nil, admin); r.status != 200 {
		t.Fatalf("admin must see alice's personal folder: %d", r.status)
	}
	// Grant view_others_personal → access opens.
	if r := e.req(t, "PUT", "/api/admin/users/bob22", map[string]any{"extraPerms": []string{"files.view_others_personal"}}, admin); r.status != 200 {
		t.Fatalf("grant view_others: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "GET", "/api/files?path=personal/alice1", nil, bob); r.status != 200 {
		t.Fatalf("bob with grant must list alice's folder: %d %s", r.status, r.raw)
	}
}

func TestThumbnailAndRangeContent(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	cookie := e.mustLogin(t, "admin1", "Admin1!")

	imgPath := filepath.Join(e.app.cfg.StorageDir, "photos", "pic.jpg")
	img := image.NewRGBA(image.Rect(0, 0, 800, 400))
	for y := 0; y < 400; y++ {
		for x := 0; x < 800; x++ {
			img.Set(x, y, color.RGBA{200, 40, 40, 255})
		}
	}
	f, err := os.Create(imgPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := jpeg.Encode(f, img, nil); err != nil {
		t.Fatal(err)
	}
	f.Close()

	th := e.req(t, "GET", "/api/files/thumb?path=photos/pic.jpg&size=thumb", nil, cookie)
	if th.status != 200 || !strings.Contains(th.header.Get("Content-Type"), "image/jpeg") {
		t.Fatalf("thumb: %d %s", th.status, th.header.Get("Content-Type"))
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(th.raw))
	if err != nil || cfg.Width != 320 {
		t.Fatalf("thumb width must be 320, got %+v err=%v", cfg, err)
	}
	// second request hits the disk cache
	th2 := e.req(t, "GET", "/api/files/thumb?path=photos/pic.jpg&size=thumb", nil, cookie)
	if th2.status != 200 || len(th2.raw) != len(th.raw) {
		t.Fatalf("cached thumb mismatch: %d vs %d bytes", th2.status, len(th2.raw))
	}

	// Range request for video-style seeking.
	req, _ := http.NewRequest("GET", e.srv.URL+"/api/files/content?path=photos/pic.jpg", nil)
	req.Header.Set("Cookie", cookie)
	req.Header.Set("X-Home-App", "1")
	req.Header.Set("Range", "bytes=0-3")
	hresp, err := e.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer hresp.Body.Close()
	body, _ := io.ReadAll(hresp.Body)
	if hresp.StatusCode != 206 || len(body) != 4 {
		t.Fatalf("range must return 206 with 4 bytes, got %d len=%d", hresp.StatusCode, len(body))
	}
}

func TestLinksStatusAndLockout(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "viewer1", "viewer", "Viewer1!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	viewer := e.mustLogin(t, "viewer1", "Viewer1!")

	if r := e.req(t, "POST", "/api/links", map[string]any{"name": "x", "url": "http://127.0.0.1:9"}, viewer); r.status != 403 {
		t.Fatalf("viewer link create must be 403, got %d", r.status)
	}
	cr := e.req(t, "POST", "/api/links", map[string]any{"name": "Ecosystem", "url": "http://127.0.0.1:1", "kind": "ecosystem"}, admin)
	if cr.status != 201 {
		t.Fatalf("admin link create: %d %s", cr.status, cr.raw)
	}
	st := e.req(t, "GET", "/api/status", nil, viewer)
	eco, _ := st.body["ecosystem"].(map[string]any)
	if eco["online"] != false {
		t.Fatalf("closed-port ecosystem must report offline: %s", st.raw)
	}
	stats, _ := st.body["stats"].(map[string]any)
	if stats == nil {
		t.Fatalf("status must include stats: %s", st.raw)
	}
	if cpu, ok := stats["cpuPercent"].(float64); !ok || cpu < 0 || cpu > 100 {
		t.Fatalf("cpuPercent must be 0-100: %v", stats["cpuPercent"])
	}
	if up, ok := stats["uptimeSec"].(float64); !ok || up < 0 {
		t.Fatalf("uptimeSec must be >=0: %v", stats["uptimeSec"])
	}
	// Lockout: 5 failures then even the right password is refused.
	for i := 0; i < 5; i++ {
		if _, r := e.login(t, "viewer1", "Wrong1!"); r.status != 401 {
			t.Fatalf("wrong login %d must be 401, got %d", i, r.status)
		}
	}
	if _, r := e.login(t, "viewer1", "Viewer1!"); r.status != 429 {
		t.Fatalf("6th attempt while locked must be 429, got %d", r.status)
	}
}

func TestThemeStylesheetsServed(t *testing.T) {
	e := newTestEnv(t)
	// Both themes are public static (login page needs its theme before sign-in).
	for path, marker := range map[string]string{
		"/styles-day.css":   "neo-brutalist",
		"/styles-night.css": "glassmorphism",
		"/login-day.css":    "neo-brutalist",
		"/login-night.css":  "glass",
		"/styles.css":       "neo-brutalist", // legacy alias → day
		"/login.css":        "neo-brutalist", // legacy alias → day
	} {
		r := e.req(t, "GET", path, nil, "")
		if r.status != 200 {
			t.Fatalf("%s must serve 200 unauthenticated, got %d", path, r.status)
		}
		if !strings.Contains(string(r.raw), marker) {
			t.Errorf("%s must contain marker %q", path, marker)
		}
	}
	// Index wires the toggle + theme bootstrap.
	idx := e.req(t, "GET", "/", map[string]any{}, "")
	_ = idx // browsers get a login redirect unauthenticated; authenticated check below
	e.seed(t, "themeadmin", "admin", "Admin1!", false)
	cookie := e.mustLogin(t, "themeadmin", "Admin1!")
	r := e.req(t, "GET", "/", nil, cookie)
	if r.status != 200 || !strings.Contains(string(r.raw), "themeToggle") ||
		!strings.Contains(string(r.raw), "home-theme") {
		t.Fatalf("index must contain the theme toggle + bootstrap, got %d", r.status)
	}
}

/* ---- regression tests for the 2026-12-10 examination (p5d) ---- */

func TestMustChangeCanLoadAppJS(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	adminCookie := e.mustLogin(t, "admin1", "Admin1!")
	cr := e.req(t, "POST", "/api/admin/users", map[string]any{
		"username": "tempuser1", "password": "Temp123!", "role": "viewer",
	}, adminCookie)
	if cr.status != 201 {
		t.Fatalf("create temp user: %d %s", cr.status, cr.raw)
	}
	cookie := e.mustLogin(t, "tempuser1", "Temp123!")
	if r := e.req(t, "GET", "/app.js", nil, cookie); r.status != 200 {
		t.Fatalf("must-change user must be able to load /app.js (F-01), got %d", r.status)
	}
	if r := e.req(t, "GET", "/api/files?path=shared", nil, cookie); r.status != 403 {
		t.Fatalf("must-change user must still be blocked from files, got %d", r.status)
	}
}

func TestMoveGuardsTopLevel(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "editor1", "editor", "Editor1!", false)
	e.seed(t, "alice1", "editor", "Alice1!", false)
	bob := e.mustLogin(t, "editor1", "Editor1!")
	for _, tc := range []struct{ from, to string }{
		{"personal", "photos"},
		{"docs", "shared"},
		{"personal/alice1", "photos"},
		{"shared/x.txt", ""},
		{"shared/x.txt", "personal"},
	} {
		r := e.req(t, "POST", "/api/files/move", map[string]any{"from": tc.from, "toDir": tc.to}, bob)
		if r.status != 400 && r.status != 403 {
			t.Fatalf("move %q -> %q must be blocked (400/403), got %d %s", tc.from, tc.to, r.status, r.raw)
		}
	}
}

func TestLockoutFreshConnections(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "viewer1", "viewer", "Viewer1!", false)
	fresh := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	loginOnce := func(pw string) int {
		b, _ := json.Marshal(map[string]any{"username": "viewer1", "password": pw})
		req, _ := http.NewRequest("POST", e.srv.URL+"/api/auth/login", bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Home-App", "1")
		resp, err := fresh.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		io.Copy(io.Discard, resp.Body)
		return resp.StatusCode
	}
	for i := 0; i < 5; i++ {
		if code := loginOnce("Wrong1!"); code != 401 {
			t.Fatalf("attempt %d must be 401, got %d", i, code)
		}
	}
	if code := loginOnce("Viewer1!"); code != 429 {
		t.Fatalf("6th attempt on fresh connections must be 429 (F-04), got %d", code)
	}
}

func TestContentServingHeadersBlockXSS(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "editor1", "editor", "Editor1!", false)
	editor := e.mustLogin(t, "editor1", "Editor1!")
	admin := e.mustLogin(t, "admin1", "Admin1!")
	if r := e.upload(t, editor, "shared", "evil.html", "<script>alert(1)</script>"); r.status != 201 {
		t.Fatalf("upload html: %d %s", r.status, r.raw)
	}
	r := e.req(t, "GET", "/api/files/content?path=shared/evil.html", nil, admin)
	if r.status != 200 {
		t.Fatalf("content: %d", r.status)
	}
	if cd := r.header.Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment") {
		t.Fatalf("html must be served as attachment, got %q", cd)
	}
	if r.header.Get("Content-Security-Policy") == "" || r.header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing CSP/nosniff: %v", r.header)
	}
	if ct := r.header.Get("Content-Type"); strings.Contains(ct, "text/html") {
		t.Fatalf("html must not be served as text/html, got %q", ct)
	}
}

func TestUploadQuotaEnforcedDuringStream(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "alice1", "editor", "Alice1!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	alice := e.mustLogin(t, "alice1", "Alice1!")
	if r := e.req(t, "PUT", "/api/admin/users/alice1", map[string]any{"quotaMB": 1}, admin); r.status != 200 {
		t.Fatalf("set quota: %d %s", r.status, r.raw)
	}
	big := strings.Repeat("x", 3<<20)
	r := e.upload(t, alice, "personal/alice1", "big.txt", big)
	if r.status != 507 {
		t.Fatalf("over-quota upload must be 507, got %d %s", r.status, r.raw)
	}
	items, _ := os.ReadDir(filepath.Join(e.app.cfg.StorageDir, "personal", "alice1"))
	for _, it := range items {
		if strings.HasPrefix(it.Name(), ".upload-") || it.Name() == "big.txt" {
			t.Fatalf("over-quota upload left residue: %s", it.Name())
		}
	}
}

func TestViewOthersPersonalIsReadOnly(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "alice1", "editor", "Alice1!", false)
	e.seed(t, "bob22", "editor", "Bob123!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	alice := e.mustLogin(t, "alice1", "Alice1!")
	bob := e.mustLogin(t, "bob22", "Bob123!")
	if r := e.upload(t, alice, "personal/alice1", "mine.txt", "secret"); r.status != 201 {
		t.Fatalf("alice upload: %d", r.status)
	}
	if r := e.req(t, "PUT", "/api/admin/users/bob22", map[string]any{"extraPerms": []string{"files.view_others_personal"}}, admin); r.status != 200 {
		t.Fatalf("grant: %d", r.status)
	}
	if r := e.upload(t, bob, "personal/alice1", "bobwrites.txt", "x"); r.status != 403 {
		t.Fatalf("view grant must not allow upload to others' personal, got %d", r.status)
	}
	if r := e.req(t, "POST", "/api/files/trash", map[string]any{"paths": []string{"personal/alice1/mine.txt"}}, bob); r.status != 403 {
		t.Fatalf("view grant must not allow trash in others' personal, got %d", r.status)
	}
	if r := e.req(t, "GET", "/api/files?path=personal/alice1", nil, bob); r.status != 200 {
		t.Fatalf("view grant must still allow listing, got %d", r.status)
	}
}

func TestTrashLivesOnStorageTree(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "editor1", "editor", "Editor1!", false)
	editor := e.mustLogin(t, "editor1", "Editor1!")
	if r := e.upload(t, editor, "shared", "trashme.txt", "bye"); r.status != 201 {
		t.Fatalf("upload: %d", r.status)
	}
	if r := e.req(t, "POST", "/api/files/trash", map[string]any{"paths": []string{"shared/trashme.txt"}}, editor); r.status != 200 {
		t.Fatalf("trash: %d %s", r.status, r.raw)
	}
	matches, _ := filepath.Glob(filepath.Join(e.app.cfg.StorageDir, ".trash", "*", "trashme.txt"))
	if len(matches) != 1 {
		t.Fatalf("trashed payload must live under storage/.trash, glob=%v", matches)
	}
	list := e.req(t, "GET", "/api/files/trash", nil, editor)
	if strings.Contains(string(list.raw), "storedPath") {
		t.Fatalf("trash list must not leak storedPath: %s", list.raw)
	}
	items, _ := list.body["items"].([]any)
	id, _ := items[0].(map[string]any)["id"].(string)
	if r := e.req(t, "POST", "/api/files/trash/restore", map[string]any{"id": id}, editor); r.status != 200 {
		t.Fatalf("restore: %d %s", r.status, r.raw)
	}
}

func TestSymlinkEscapeBlocked(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "viewer1", "viewer", "Viewer1!", false)
	outside := filepath.Join(e.app.cfg.StorageDir, "..", "outside-secret")
	if err := os.MkdirAll(outside, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("OUTSIDE"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(e.app.cfg.StorageDir, "photos", "escapelink")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("symlink unavailable here: %v", err)
	}
	viewer := e.mustLogin(t, "viewer1", "Viewer1!")
	r := e.req(t, "GET", "/api/files/content?path=photos/escapelink/secret.txt", nil, viewer)
	if r.status == 200 {
		t.Fatalf("symlink escape must be blocked, got 200 with body %q", r.raw)
	}
}

func TestWebpThumbRequiresDownload(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "viewer1", "viewer", "Viewer1!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	viewer := e.mustLogin(t, "viewer1", "Viewer1!")
	roles := e.req(t, "GET", "/api/admin/roles", nil, admin)
	raw := roles.body["roles"].(map[string]any)
	m := raw["family"].(map[string]any)
	kept := []any{}
	for _, p := range m["permissions"].([]any) {
		if p != "files.download" {
			kept = append(kept, p)
		}
	}
	m["permissions"] = kept
	raw["family"] = m
	if r := e.req(t, "PUT", "/api/admin/roles", map[string]any{"roles": raw}, admin); r.status != 200 {
		t.Fatalf("strip download: %d %s", r.status, r.raw)
	}
	webpPath := filepath.Join(e.app.cfg.StorageDir, "shared", "fake.webp")
	if err := os.WriteFile(webpPath, []byte("RIFFxxxxWEBPVP8 "), 0o600); err != nil {
		t.Fatal(err)
	}
	if r := e.req(t, "GET", "/api/files/thumb?path=shared/fake.webp&size=thumb", nil, viewer); r.status != 403 {
		t.Fatalf("webp thumb without download perm must be 403, got %d", r.status)
	}
}

func TestLogoutRevokesAndChangePasswordThrottled(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "editor1", "editor", "Editor1!", false)
	cookie := e.mustLogin(t, "editor1", "Editor1!")
	if r := e.req(t, "POST", "/api/auth/logout", map[string]any{}, cookie); r.status != 200 {
		t.Fatalf("logout: %d", r.status)
	}
	if r := e.req(t, "GET", "/api/files?path=shared", nil, cookie); r.status != 401 {
		t.Fatalf("cookie must be revoked after logout (F-16), got %d", r.status)
	}
	cookie2 := e.mustLogin(t, "editor1", "Editor1!")
	for i := 0; i < 5; i++ {
		r := e.req(t, "POST", "/api/auth/change-password", map[string]any{"currentPassword": "Wrong1!", "newPassword": "New123!"}, cookie2)
		if r.status != 401 {
			t.Fatalf("wrong current %d must be 401, got %d", i, r.status)
		}
	}
	r := e.req(t, "POST", "/api/auth/change-password", map[string]any{"currentPassword": "Wrong1!", "newPassword": "New123!"}, cookie2)
	if r.status != 429 {
		t.Fatalf("6th wrong-current attempt must be 429 (F-20), got %d", r.status)
	}
}

/* ---- p5e feature tests ---- */

func TestWifiPayloadEscaping(t *testing.T) {
	got := wifiPayload(WifiSettings{SSID: "My;Net,1", Password: `p:a;s"s\w`, Security: "WPA"})
	want := `WIFI:T:WPA;S:My\;Net\,1;P:p\:a\;s\"s\\w;;`
	if got != want {
		t.Fatalf("payload mismatch:\n got %s\nwant %s", got, want)
	}
	if got := wifiPayload(WifiSettings{SSID: "Cafe", Security: "nopass"}); got != "WIFI:T:nopass;S:Cafe;;" {
		t.Fatalf("nopass payload: %s", got)
	}
}

func TestWifiSettingsAndQR(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "viewer1", "viewer", "Viewer1!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	viewer := e.mustLogin(t, "viewer1", "Viewer1!")

	put := e.req(t, "PUT", "/api/settings/wifi", map[string]any{"ssid": "HomeNet", "password": "HomeWifi1", "security": "WPA"}, viewer)
	if put.status != 403 {
		t.Fatalf("viewer must not set Wi-Fi (403), got %d", put.status)
	}
	put = e.req(t, "PUT", "/api/settings/wifi", map[string]any{"ssid": "HomeNet", "password": "HomeWifi1", "security": "WPA"}, admin)
	if put.status != 200 {
		t.Fatalf("admin set Wi-Fi: %d %s", put.status, put.raw)
	}
	plain := e.req(t, "GET", "/api/settings/wifi", nil, admin)
	if plain.status != 200 || strings.Contains(string(plain.raw), "HomeWifi1") {
		t.Fatalf("default GET must mask password: %d %s", plain.status, plain.raw)
	}
	reveal := e.req(t, "GET", "/api/settings/wifi?reveal=1", nil, admin)
	if reveal.status != 200 || bodyStr(reveal, "password") != "HomeWifi1" {
		t.Fatalf("reveal must return password for admin: %d %s", reveal.status, reveal.raw)
	}
	bad := e.req(t, "PUT", "/api/settings/wifi", map[string]any{"ssid": "X", "password": "short", "security": "WPA"}, admin)
	if bad.status != 400 {
		t.Fatalf("short WPA password must be 400, got %d", bad.status)
	}
	qr := e.req(t, "GET", "/api/settings/wifi-qr.png", nil, admin)
	if qr.status != 200 || !strings.Contains(qr.header.Get("Content-Type"), "image/png") || len(qr.raw) < 8 || qr.raw[1] != 'P' {
		t.Fatalf("QR must be PNG for admin: %d ct=%q len=%d", qr.status, qr.header.Get("Content-Type"), len(qr.raw))
	}
	if r := e.req(t, "GET", "/api/settings/wifi-qr.png", nil, viewer); r.status != 200 {
		t.Fatalf("viewer QR share must work (p5f-2), got %d", r.status)
	}
}

func TestNotesACLs(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "alice1", "editor", "Alice1!", false)
	e.seed(t, "bob22", "viewer", "Bob123!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	alice := e.mustLogin(t, "alice1", "Alice1!")
	bob := e.mustLogin(t, "bob22", "Bob123!")

	cr := e.req(t, "POST", "/api/notes", map[string]any{"title": "Alice personal", "body": "secret diary", "scope": "personal"}, alice)
	if cr.status != 201 {
		t.Fatalf("alice personal create: %d %s", cr.status, cr.raw)
	}
	personalID, _ := cr.body["note"].(map[string]any)["id"].(string)
	cr2 := e.req(t, "POST", "/api/notes", map[string]any{"title": "Shared list", "body": "buy milk", "scope": "shared"}, alice)
	if cr2.status != 201 {
		t.Fatalf("alice shared create: %d %s", cr2.status, cr2.raw)
	}
	sharedID, _ := cr2.body["note"].(map[string]any)["id"].(string)

	// Viewer: personal OK, shared create/edit forbidden, shared read OK.
	if r := e.req(t, "POST", "/api/notes", map[string]any{"title": "Bob note", "body": "hi", "scope": "personal"}, bob); r.status != 201 {
		t.Fatalf("viewer personal create must work: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "POST", "/api/notes", map[string]any{"title": "Bob shared", "body": "x", "scope": "shared"}, bob); r.status != 403 {
		t.Fatalf("viewer shared create must be 403, got %d", r.status)
	}
	list := e.req(t, "GET", "/api/notes?scope=shared", nil, bob)
	if list.status != 200 || !strings.Contains(string(list.raw), "Shared list") {
		t.Fatalf("viewer must read shared notes: %d %s", list.status, list.raw)
	}
	listP := e.req(t, "GET", "/api/notes?scope=personal", nil, bob)
	if strings.Contains(string(listP.raw), "Alice personal") {
		t.Fatalf("bob must not list alice's personal notes: %s", listP.raw)
	}
	if r := e.req(t, "PUT", "/api/notes/"+sharedID, map[string]any{"title": "Hacked", "body": "x", "scope": "shared"}, bob); r.status != 403 {
		t.Fatalf("viewer shared edit must be 403, got %d", r.status)
	}
	if r := e.req(t, "PUT", "/api/notes/"+personalID, map[string]any{"title": "Hacked", "body": "x", "scope": "personal"}, bob); r.status != 403 {
		t.Fatalf("other's personal edit must be 403, got %d", r.status)
	}
	if r := e.req(t, "DELETE", "/api/notes/"+sharedID, nil, bob); r.status != 403 {
		t.Fatalf("viewer shared delete must be 403, got %d", r.status)
	}
	// Editor (author) edits shared; admin deletes it.
	if r := e.req(t, "PUT", "/api/notes/"+sharedID, map[string]any{"title": "Shared list v2", "body": "buy milk & eggs", "scope": "shared"}, alice); r.status != 200 {
		t.Fatalf("author shared edit: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "DELETE", "/api/notes/"+sharedID, nil, admin); r.status != 200 {
		t.Fatalf("admin shared delete: %d %s", r.status, r.raw)
	}
	// Scope change personal -> shared by owner with notes.write.
	if r := e.req(t, "PUT", "/api/notes/"+personalID, map[string]any{"title": "Alice personal", "body": "secret diary", "scope": "shared"}, alice); r.status != 200 {
		t.Fatalf("owner share scope change: %d %s", r.status, r.raw)
	}
}

func TestLinkEdit(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "viewer1", "viewer", "Viewer1!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	viewer := e.mustLogin(t, "viewer1", "Viewer1!")
	links := e.req(t, "GET", "/api/links", nil, admin)
	arr, _ := links.body["links"].([]any)
	if len(arr) == 0 {
		t.Fatal("seeded ecosystem link expected")
	}
	id, _ := arr[0].(map[string]any)["id"].(string)
	if r := e.req(t, "PUT", "/api/links/"+id, map[string]any{"url": "http://192.168.1.50:3000"}, viewer); r.status != 403 {
		t.Fatalf("viewer link edit must be 403, got %d", r.status)
	}
	if r := e.req(t, "PUT", "/api/links/"+id, map[string]any{"url": "http://192.168.1.50:3000", "name": "Renamed Eco"}, admin); r.status != 200 {
		t.Fatalf("admin link edit: %d %s", r.status, r.raw)
	}
	after := e.req(t, "GET", "/api/links", nil, admin)
	if !strings.Contains(string(after.raw), "Renamed Eco") || !strings.Contains(string(after.raw), "192.168.1.50") {
		t.Fatalf("edit must persist: %s", after.raw)
	}
}

/* ---- p5f feature tests ---- */

func TestRolesMigrationV3(t *testing.T) {
	e := newTestEnv(t)
	old := RolesStore{Version: 1, Roles: map[string]RoleDef{
		"admin":  {Label: "Admin", Permissions: []string{"users.manage", "roles.manage"}},
		"editor": {Label: "Editor", Permissions: []string{"files.browse"}},
		"viewer": {Label: "Viewer", Permissions: []string{"files.browse"}},
	}}
	if err := writeJSONAtomic(filepath.Join(e.app.authDir(), "roles.json"), old); err != nil {
		t.Fatal(err)
	}
	// Invalidate the in-memory snapshot so the loader re-reads the file.
	e.app.cacheMu.Lock()
	e.app.rolesSnap = nil
	e.app.rolesSnapStamp = fileStamp{}
	e.app.cacheMu.Unlock()
	roles, err := e.app.loadRoles()
	if err != nil {
		t.Fatal(err)
	}
	if roles.Version != 4 {
		t.Fatalf("version must migrate to 4, got %d", roles.Version)
	}
	admin := &User{Username: "xadmin", Role: "admin"}
	for _, p := range []string{"settings.manage", "notifications.read", "notifications.manage", "notes.read", "notes.write"} {
		if !admin.hasPerm(roles, p) {
			t.Errorf("migrated admin must gain %s", p)
		}
	}
	editor := &User{Username: "xeditor", Role: "editor"}
	if !editor.hasPerm(roles, "notes.write") || !editor.hasPerm(roles, "notifications.read") || editor.hasPerm(roles, "settings.manage") {
		t.Fatal("migrated editor perms wrong")
	}
	viewer := &User{Username: "xviewer", Role: "viewer"}
	if !viewer.hasPerm(roles, "notes.read") || !viewer.hasPerm(roles, "notifications.read") || viewer.hasPerm(roles, "notes.write") || viewer.hasPerm(roles, "notifications.manage") {
		t.Fatal("migrated viewer perms wrong")
	}
}

func TestNotificationsBroadcast(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "alice1", "editor", "Alice1!", false)
	e.seed(t, "bob22", "viewer", "Bob123!", false)
	e.seed(t, "carol1", "viewer", "Carol1!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	alice := e.mustLogin(t, "alice1", "Alice1!")
	bob := e.mustLogin(t, "bob22", "Bob123!")
	carol := e.mustLogin(t, "carol1", "Carol1!")

	if r := e.req(t, "POST", "/api/admin/notifications", map[string]any{"title": "Nope", "body": "x", "audience": "all"}, bob); r.status != 403 {
		t.Fatalf("viewer broadcast create must be 403, got %d", r.status)
	}
	cr := e.req(t, "POST", "/api/admin/notifications", map[string]any{"title": "Hello viewers", "body": "read me", "level": "warn", "audience": "viewer"}, admin)
	if cr.status != 201 {
		t.Fatalf("admin broadcast: %d %s", cr.status, cr.raw)
	}
	notif, _ := cr.body["notification"].(map[string]any)
	id, _ := notif["id"].(string)
	if notif["recipients"].(float64) != 2 {
		t.Fatalf("recipients must be 2 viewers, got %v", notif["recipients"])
	}
	if r := e.req(t, "GET", "/api/notifications", nil, alice); strings.Contains(string(r.raw), "Hello viewers") {
		t.Fatalf("editor must not see viewer-audience broadcast: %s", r.raw)
	}
	list := e.req(t, "GET", "/api/notifications", nil, bob)
	if list.status != 200 || list.body["unread"].(float64) != 1 {
		t.Fatalf("bob unread must be 1: %d %s", list.status, list.raw)
	}
	if r := e.req(t, "POST", "/api/notifications/"+id+"/read", map[string]any{}, bob); r.status != 200 {
		t.Fatalf("bob mark read: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "GET", "/api/notifications", nil, bob); r.body["unread"].(float64) != 0 {
		t.Fatalf("bob unread must clear: %s", r.raw)
	}
	if r := e.req(t, "GET", "/api/notifications", nil, carol); r.body["unread"].(float64) != 1 {
		t.Fatalf("carol unread must be unaffected by bob's read: %s", r.raw)
	}
	adminList := e.req(t, "GET", "/api/admin/notifications", nil, admin)
	if !strings.Contains(string(adminList.raw), `"readCount":1`) {
		t.Fatalf("admin list must show readCount 1: %s", adminList.raw)
	}
	if r := e.req(t, "DELETE", "/api/admin/notifications/"+id, nil, bob); r.status != 403 {
		t.Fatalf("viewer delete broadcast must be 403, got %d", r.status)
	}
	// Expired notifications are filtered from the user list.
	e.app.mu.Lock()
	store, _ := e.app.loadNotifications()
	store.Notifications = append(store.Notifications, &Notification{
		ID: "expired1", Title: "Old news", Body: "gone", Level: "info", Audience: "all",
		CreatedBy: "admin1", CreatedAt: "2020-01-01T00:00:00Z", ExpiresAt: "2020-01-02T00:00:00Z",
	})
	_ = e.app.saveNotifications(store)
	e.app.mu.Unlock()
	if r := e.req(t, "GET", "/api/notifications", nil, carol); strings.Contains(string(r.raw), "Old news") {
		t.Fatalf("expired broadcast must be filtered: %s", r.raw)
	}
	if r := e.req(t, "DELETE", "/api/admin/notifications/"+id, nil, admin); r.status != 200 {
		t.Fatalf("admin delete broadcast: %d %s", r.status, r.raw)
	}
}

func TestLinkVisibilityAndWifiShare(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "viewer1", "viewer", "Viewer1!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	viewer := e.mustLogin(t, "viewer1", "Viewer1!")

	// Router Admin seeded link migrates to admin-only visibility on load.
	links, err := e.app.loadLinks()
	if err != nil {
		t.Fatal(err)
	}
	routerID := ""
	for _, l := range links {
		if l.Name == "Router Admin" {
			routerID = l.ID
			if l.Visibility != "admin" {
				t.Fatalf("Router Admin must migrate to admin visibility, got %q", l.Visibility)
			}
		}
	}
	if routerID == "" {
		// Seed a router-like link the way the UAT seed script does, then reload.
		cr := e.req(t, "POST", "/api/links", map[string]any{"name": "Router Admin", "url": "http://192.168.1.1"}, admin)
		if cr.status != 201 {
			t.Fatalf("seed router link: %d %s", cr.status, cr.raw)
		}
		link, _ := cr.body["link"].(map[string]any)
		routerID, _ = link["id"].(string)
		if r := e.req(t, "PUT", "/api/links/"+routerID, map[string]any{"visibility": "admin"}, admin); r.status != 200 {
			t.Fatalf("set visibility: %d %s", r.status, r.raw)
		}
	}
	// Visibility persists in the API payload.
	got := e.req(t, "GET", "/api/links", nil, admin)
	if !strings.Contains(string(got.raw), `"visibility":"admin"`) {
		t.Fatalf("visibility must persist: %s", got.raw)
	}
	if r := e.req(t, "PUT", "/api/links/"+routerID, map[string]any{"visibility": "everyone"}, admin); r.status != 400 {
		t.Fatalf("invalid visibility must be 400, got %d", r.status)
	}

	// Wi-Fi share split: viewer sees status + QR, never the password.
	if r := e.req(t, "PUT", "/api/settings/wifi", map[string]any{"ssid": "HomeNet", "password": "HomeWifi1", "security": "WPA"}, admin); r.status != 200 {
		t.Fatalf("admin set wifi: %d %s", r.status, r.raw)
	}
	st := e.req(t, "GET", "/api/settings/wifi", nil, viewer)
	if st.status != 200 || bodyStr(st, "ssid") != "HomeNet" || strings.Contains(string(st.raw), "HomeWifi1") || strings.Contains(string(st.raw), `"password"`) {
		t.Fatalf("viewer wifi status must hide password: %d %s", st.status, st.raw)
	}
	reveal := e.req(t, "GET", "/api/settings/wifi?reveal=1", nil, viewer)
	if strings.Contains(string(reveal.raw), "HomeWifi1") {
		t.Fatalf("viewer reveal must never return password: %s", reveal.raw)
	}
	qr := e.req(t, "GET", "/api/settings/wifi-qr.png", nil, viewer)
	if qr.status != 200 || !strings.Contains(qr.header.Get("Content-Type"), "image/png") {
		t.Fatalf("viewer QR share must work: %d %s", qr.status, qr.header.Get("Content-Type"))
	}
	if r := e.req(t, "PUT", "/api/settings/wifi", map[string]any{"ssid": "Evil", "password": "EvilWifi1", "security": "WPA"}, viewer); r.status != 403 {
		t.Fatalf("viewer wifi PUT must stay 403, got %d", r.status)
	}
}

func TestUIVersionChangesOnDataChange(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")

	v0 := e.app.uiVersionNow()
	if v1 := e.app.uiVersionNow(); v1 != v0 {
		t.Fatalf("ui version must be stable without changes: %s vs %s", v0, v1)
	}
	// Endpoint agrees with the computed version.
	r := e.req(t, "GET", "/api/ui-version", nil, admin)
	if r.status != 200 || bodyStr(r, "version") != v0 {
		t.Fatalf("ui-version endpoint mismatch: %d %s", r.status, r.raw)
	}
	// Link visibility flip must change the version (hard-refresh push).
	cr := e.req(t, "POST", "/api/links", map[string]any{"name": "PortalX", "url": "http://192.168.1.9"}, admin)
	if cr.status != 201 {
		t.Fatalf("create link: %d %s", cr.status, cr.raw)
	}
	link, _ := cr.body["link"].(map[string]any)
	id, _ := link["id"].(string)
	v1 := e.app.uiVersionNow()
	if v1 == v0 {
		t.Fatal("ui version must change after link create")
	}
	if r := e.req(t, "PUT", "/api/links/"+id, map[string]any{"visibility": "admin"}, admin); r.status != 200 {
		t.Fatalf("set visibility: %d %s", r.status, r.raw)
	}
	if e.app.uiVersionNow() == v1 {
		t.Fatal("ui version must change after visibility flip")
	}
	// Wi-Fi SSID change must change the version; password-only change must not.
	v2 := e.app.uiVersionNow()
	if r := e.req(t, "PUT", "/api/settings/wifi", map[string]any{"ssid": "Ansari FAMILY", "password": "Ansariamar8760", "security": "WPA"}, admin); r.status != 200 {
		t.Fatalf("set wifi: %d %s", r.status, r.raw)
	}
	v3 := e.app.uiVersionNow()
	if v3 == v2 {
		t.Fatal("ui version must change after wifi SSID set")
	}
	if r := e.req(t, "PUT", "/api/settings/wifi", map[string]any{"ssid": "Ansari FAMILY", "password": "DifferentPw1", "security": "WPA"}, admin); r.status != 200 {
		t.Fatalf("set wifi pw: %d %s", r.status, r.raw)
	}
	if e.app.uiVersionNow() != v3 {
		t.Fatal("ui version must not change on wifi password-only change")
	}
	// Served index must embed the current combined version (no reload loop).
	idx := e.req(t, "GET", "/", nil, admin)
	if !strings.Contains(string(idx.raw), `name="home-ui-version" content="`+e.app.uiVersionNow()+`"`) {
		t.Fatalf("index must embed current ui version: %s", idx.raw[:min(200, len(idx.raw))])
	}
}

func TestDeleteUserArchivesPersonalFolder(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "admin1", "admin", "Admin1!", false)
	e.seed(t, "carol1", "editor", "Carol1!", false)
	admin := e.mustLogin(t, "admin1", "Admin1!")
	carol := e.mustLogin(t, "carol1", "Carol1!")
	if r := e.upload(t, carol, "personal/carol1", "keep.txt", "precious"); r.status != 201 {
		t.Fatalf("carol upload: %d %s", r.status, r.raw)
	}
	if r := e.req(t, "DELETE", "/api/admin/users/carol1", nil, admin); r.status != 200 {
		t.Fatalf("delete user: %d %s", r.status, r.raw)
	}
	archived := filepath.Join(e.app.cfg.StorageDir, "personal", "_orphaned-carol1-")
	matches, _ := filepath.Glob(archived + "*")
	if len(matches) != 1 {
		t.Fatalf("personal folder must be archived, glob=%v", matches)
	}
	if _, err := os.Stat(filepath.Join(matches[0], "keep.txt")); err != nil {
		t.Fatalf("archived file must survive user deletion: %v", err)
	}
	if _, r := e.login(t, "carol1", "Carol1!"); r.status != 401 {
		t.Fatalf("deleted user must not log in, got %d", r.status)
	}
	_ = fmt.Sprintf
}

func TestThumbCacheInStorageAndMigration(t *testing.T) {
	e := newTestEnv(t)
	app := e.app
	if got, want := app.thumbDir(), filepath.Join(app.cfg.StorageDir, "thumbs"); got != want {
		t.Fatalf("thumbDir = %s, want %s", got, want)
	}
	legacy := app.legacyThumbDir()
	if err := os.MkdirAll(legacy, 0o750); err != nil {
		t.Fatal(err)
	}
	seed := []byte("fake-jpeg-cache")
	if err := os.WriteFile(filepath.Join(legacy, "abc.jpg"), seed, 0o640); err != nil {
		t.Fatal(err)
	}
	app.migrateThumbCache()
	got, err := os.ReadFile(filepath.Join(app.thumbDir(), "abc.jpg"))
	if err != nil || string(got) != string(seed) {
		t.Fatalf("migrated thumb = %q err=%v", got, err)
	}
	// ensureThumb generates the preview cache file under storage.
	src := filepath.Join(app.cfg.StorageDir, "photos", "pic.jpg")
	if err := os.MkdirAll(filepath.Dir(src), 0o750); err != nil {
		t.Fatal(err)
	}
	img := image.NewRGBA(image.Rect(0, 0, 1400, 20))
	for x := 0; x < 1400; x++ {
		img.Set(x, 10, color.RGBA{200, 30, 30, 255})
	}
	f, err := os.Create(src)
	if err != nil {
		t.Fatal(err)
	}
	if err := jpeg.Encode(f, img, nil); err != nil {
		t.Fatal(err)
	}
	f.Close()
	info, err := os.Stat(src)
	if err != nil {
		t.Fatal(err)
	}
	cachePath, err := app.ensureThumb(src, info, "preview")
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(cachePath) != app.thumbDir() {
		t.Fatalf("cache path %s not under %s", cachePath, app.thumbDir())
	}
	cf, err := os.Open(cachePath)
	if err != nil {
		t.Fatal(err)
	}
	defer cf.Close()
	cfgImg, _, err := image.DecodeConfig(cf)
	if err != nil || cfgImg.Width != 1280 {
		t.Fatalf("preview width = %d err=%v, want 1280", cfgImg.Width, err)
	}
}

func TestTLSRedirectHandler(t *testing.T) {
	h := tlsRedirectHandler("0.0.0.0:8443")
	req := httptest.NewRequest("GET", "http://192.168.10.8:8081/files?x=1", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 301 {
		t.Fatalf("redirect status = %d, want 301", rec.Code)
	}
	if loc := rec.Header().Get("Location"); loc != "https://192.168.10.8:8443/files?x=1" {
		t.Fatalf("redirect location = %q", loc)
	}
	h443 := tlsRedirectHandler("0.0.0.0:443")
	rec2 := httptest.NewRecorder()
	h443.ServeHTTP(rec2, httptest.NewRequest("GET", "http://192.168.10.9/", nil))
	if loc := rec2.Header().Get("Location"); loc != "https://192.168.10.9/" {
		t.Fatalf("redirect 443 location = %q", loc)
	}
}

func TestSecurityHeadersHSTSUnderTLS(t *testing.T) {
	e := newTestEnv(t)
	srv := httptest.NewTLSServer(e.app.routes())
	defer srv.Close()
	resp, err := srv.Client().Get(srv.URL + "/api/health")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if got := resp.Header.Get("Strict-Transport-Security"); got == "" {
		t.Fatalf("HSTS header must be present over TLS, got %q", got)
	}
	// Plain HTTP must NOT carry HSTS.
	plain := httptest.NewServer(e.app.routes())
	defer plain.Close()
	presp, err := plain.Client().Get(plain.URL + "/api/health")
	if err != nil {
		t.Fatal(err)
	}
	defer presp.Body.Close()
	if got := presp.Header.Get("Strict-Transport-Security"); got != "" {
		t.Fatalf("HSTS must be absent over plain HTTP, got %q", got)
	}
}

func TestGenerateThumbHandlesConcatenatedJPEG(t *testing.T) {
	e := newTestEnv(t)
	// Build a small JPEG, then append a second JPEG (MPO-like multi-image file).
	mk := func(col color.RGBA) []byte {
		img := image.NewRGBA(image.Rect(0, 0, 64, 48))
		for y := 0; y < 48; y++ {
			for x := 0; x < 64; x++ {
				img.Set(x, y, col)
			}
		}
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, img, nil); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}
	first := mk(color.RGBA{220, 40, 40, 255})
	data := append(append([]byte{}, first...), mk(color.RGBA{40, 40, 220, 255})...)
	if trunc := jpegFirstImage(data); trunc == nil || len(trunc) != len(first) {
		t.Fatalf("jpegFirstImage must return exactly the first image (%d bytes), got %v", len(first), trunc == nil)
	}
	src := filepath.Join(e.app.cfg.StorageDir, "photos", "concat.jpg")
	if err := os.WriteFile(src, data, 0o640); err != nil {
		t.Fatal(err)
	}
	cachePath := filepath.Join(e.app.thumbDir(), "concat-thumb.jpg")
	if err := e.app.generateThumb(src, cachePath, "thumb"); err != nil {
		t.Fatalf("generateThumb on concatenated JPEG: %v", err)
	}
	if _, err := os.Stat(cachePath); err != nil {
		t.Fatalf("thumb not created: %v", err)
	}
}

func TestDeviceTokenLoginFlow(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "deviceuser", "family", "DevicePass1!", false)

	doReq := func(method, path string, body any, cookie string, extra map[string]string) resp {
		t.Helper()
		var reader io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			reader = bytes.NewReader(b)
		}
		r, err := http.NewRequest(method, e.srv.URL+path, reader)
		if err != nil {
			t.Fatal(err)
		}
		if body != nil {
			r.Header.Set("Content-Type", "application/json")
		}
		r.Header.Set("X-Home-App", "1")
		for k, v := range extra {
			r.Header.Set(k, v)
		}
		if cookie != "" {
			r.Header.Set("Cookie", cookie)
		}
		hresp, err := e.client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer hresp.Body.Close()
		raw, _ := io.ReadAll(hresp.Body)
		var m map[string]any
		_ = json.Unmarshal(raw, &m)
		return resp{status: hresp.StatusCode, body: m, header: hresp.Header, raw: raw}
	}
	cookieOf := func(r resp) string {
		return strings.Split(r.header.Get("Set-Cookie"), ";")[0]
	}

	// 1) Password login with device enrollment mints a token.
	r1 := doReq("POST", "/api/auth/login",
		map[string]any{"username": "deviceuser", "password": "DevicePass1!"}, "",
		map[string]string{"X-Device-Enroll": "1", "X-Device-Label": "test-phone"})
	if r1.status != 200 {
		t.Fatalf("enroll login: %d %s", r1.status, r1.raw)
	}
	token, _ := r1.body["deviceToken"].(string)
	if token == "" || !strings.HasPrefix(token, "hdt_") {
		t.Fatalf("expected deviceToken in login response, got %s", r1.raw)
	}

	// 2) Wrong token is rejected.
	rBad := doReq("POST", "/api/auth/device-login", map[string]any{"token": "hdt_wrong"}, "", nil)
	if rBad.status != 401 {
		t.Fatalf("bad token: want 401, got %d %s", rBad.status, rBad.raw)
	}

	// 3) Correct token exchanges for a fresh session.
	r2 := doReq("POST", "/api/auth/device-login", map[string]any{"token": token}, "", nil)
	if r2.status != 200 {
		t.Fatalf("device login: %d %s", r2.status, r2.raw)
	}
	cookie2 := cookieOf(r2)
	if !strings.Contains(cookie2, "home_session=") {
		t.Fatalf("device login must set session cookie, got %q", r2.header.Get("Set-Cookie"))
	}
	me := doReq("GET", "/api/auth/me", nil, cookie2, nil)
	if me.body["authenticated"] != true {
		t.Fatalf("session from device login not authenticated: %s", me.raw)
	}

	// 4) Logout kills the session but NOT the device token (fingerprint
	// re-login after logout is the whole point of the flow).
	rOut := doReq("POST", "/api/auth/logout", nil, cookie2, nil)
	if rOut.status != 200 {
		t.Fatalf("logout: %d %s", rOut.status, rOut.raw)
	}
	r3 := doReq("POST", "/api/auth/device-login", map[string]any{"token": token}, "", nil)
	if r3.status != 200 {
		t.Fatalf("device login after logout: %d %s", r3.status, r3.raw)
	}
	cookie3 := cookieOf(r3)

	// 5) Password change bumps SessionVersion -> old device token dies.
	rPw := doReq("POST", "/api/auth/change-password",
		map[string]any{"currentPassword": "DevicePass1!", "newPassword": "DevicePass2!"}, cookie3, nil)
	if rPw.status != 200 {
		t.Fatalf("change password: %d %s", rPw.status, rPw.raw)
	}
	r4 := doReq("POST", "/api/auth/device-login", map[string]any{"token": token}, "", nil)
	if r4.status != 401 {
		t.Fatalf("device token after password change: want 401, got %d %s", r4.status, r4.raw)
	}
}
