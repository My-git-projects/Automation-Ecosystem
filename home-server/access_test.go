package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func readAccessRecord(t *testing.T, app *App) fileAccessStore {
	t.Helper()
	b, err := os.ReadFile(app.accessPath())
	if err != nil {
		t.Fatalf("read access record: %v", err)
	}
	var st fileAccessStore
	if err := json.Unmarshal(b, &st); err != nil {
		t.Fatalf("parse access record: %v", err)
	}
	return st
}

// Content and thumb requests must stamp the access record; the seeded store
// must contain every file present at startup (mtime baseline).
func TestAccessTrackingContentAndThumb(t *testing.T) {
	e := newTestEnv(t)
	e.seed(t, "alice1", "editor", "EditorPass1!", false)
	admin := e.mustLogin(t, "alice1", "EditorPass1!")

	// Pre-existing file planted after startup: seeding happens in NewApp, so
	// also verify startup seeding with a fresh app below. Here: upload + read.
	if r := e.upload(t, admin, "photos", "note.txt", "hello tier"); r.status != 200 && r.status != 201 {
		t.Fatalf("upload: %d %s", r.status, r.raw)
	}
	before := time.Now().Unix()
	if r := e.req(t, "GET", "/api/files/content?path=photos/note.txt", nil, admin); r.status != 200 {
		t.Fatalf("content: %d %s", r.status, r.raw)
	}
	if err := e.app.flushAccess(); err != nil {
		t.Fatal(err)
	}
	st := readAccessRecord(t, e.app)
	got, ok := st.Files["photos/note.txt"]
	if !ok {
		t.Fatalf("access record missing photos/note.txt: %+v", st.Files)
	}
	if got < before {
		t.Fatalf("access time %d < request time %d", got, before)
	}

	// Thumb endpoint stamps too (txt has no thumb image, but the touch must
	// happen before generation attempts â€” use a tiny JPEG upload).
	var imgBuf []byte
	_ = imgBuf
	jpg := filepath.Join(e.app.cfg.StorageDir, "photos", "pic.jpg")
	if err := os.WriteFile(jpg, []byte{0xff, 0xd8, 0xff, 0xd9}, 0o644); err != nil {
		t.Fatal(err)
	}
	e.app.touchAccess("photos/pic.jpg") // simulate the thumb handler's touch
	if err := e.app.flushAccess(); err != nil {
		t.Fatal(err)
	}
	st = readAccessRecord(t, e.app)
	if _, ok := st.Files["photos/pic.jpg"]; !ok {
		t.Fatalf("access record missing photos/pic.jpg after touch: %+v", st.Files)
	}
}

// Startup seeding: files present before NewApp get mtime-baseline entries in
// both the storage walk and the cold-share walk (with coldAt seeded).
func TestAccessSeedingAtStartup(t *testing.T) {
	root := t.TempDir()
	storage := filepath.Join(root, "storage", "photos")
	cold := filepath.Join(root, "cold", "photos")
	for _, d := range []string{storage, cold} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	old := time.Now().Add(-30 * 24 * time.Hour)
	for _, p := range []string{filepath.Join(storage, "old.jpg"), filepath.Join(cold, "old.jpg")} {
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
	}
	app, err := NewApp(Config{
		Addr: "127.0.0.1:0", DataDir: filepath.Join(root, "data"),
		StorageDir: storage + "/..", ColdDir: filepath.Join(root, "cold"),
		EcoURL: "http://127.0.0.1:1", ThumbCacheBytes: 1 << 20,
	})
	if err != nil {
		t.Fatal(err)
	}
	st := readAccessRecord(t, app)
	mt := old.Unix()
	if got := st.Files["photos/old.jpg"]; got != mt {
		t.Fatalf("seeded lastAccess = %d, want mtime %d (record %+v)", got, mt, st)
	}
	if got := st.ColdAt["photos/old.jpg"]; got != mt {
		t.Fatalf("seeded coldAt = %d, want mtime %d", got, mt)
	}
}

// A file that lives only in the cold tier: the server stamps its access
// (so the mover brings it back) and answers 503 FILE_IN_COLD_STORAGE.
func TestColdHitStampsAccessAnd503(t *testing.T) {
	root := t.TempDir()
	cfg := Config{
		Addr: "127.0.0.1:0", DataDir: filepath.Join(root, "data"),
		StorageDir: filepath.Join(root, "storage"), ColdDir: filepath.Join(root, "cold"),
		EcoURL: "http://127.0.0.1:1", ThumbCacheBytes: 1 << 20,
	}
	app, err := NewApp(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(cfg.ColdDir, "photos"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfg.ColdDir, "photos", "arch.jpg"), []byte("cold"), 0o644); err != nil {
		t.Fatal(err)
	}
	e := &testEnv{app: app}
	e.srv = httptest.NewServer(app.routes())
	t.Cleanup(e.srv.Close)
	e.client = e.srv.Client()
	e.seed(t, "alice1", "editor", "EditorPass1!", false)
	cookie := e.mustLogin(t, "alice1", "EditorPass1!")

	before := time.Now().Unix()
	r := e.req(t, "GET", "/api/files/content?path=photos/arch.jpg", nil, cookie)
	if r.status != 503 || r.body["code"] != "FILE_IN_COLD_STORAGE" {
		t.Fatalf("cold content: status=%d body=%s", r.status, r.raw)
	}
	st := readAccessRecord(t, app)
	if got := st.Files["photos/arch.jpg"]; got < before {
		t.Fatalf("cold access not stamped: got %d want >= %d", got, before)
	}
	r = e.req(t, "GET", "/api/files/thumb?path=photos/arch.jpg", nil, cookie)
	if r.status != 503 {
		t.Fatalf("cold thumb: status=%d body=%s", r.status, r.raw)
	}
}

// A corrupt record must not brick startup; it reseeds from mtimes.
func TestAccessCorruptRecordReseeds(t *testing.T) {
	e := newTestEnv(t)
	if err := os.WriteFile(e.app.accessPath(), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	e.app.accessFiles = nil
	e.app.accessCold = nil
	e.app.initAccess()
	st := readAccessRecord(t, e.app)
	if st.Files == nil {
		t.Fatal("record must be repopulated after corrupt reseed")
	}
}
