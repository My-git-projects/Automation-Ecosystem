package main

// File-access tracking for the two-location cold tier (see deploy/cold-tier.py).
// The server records the last HTTP access time per logical path in
// <data>/file-access.json; a scheduled job on the Centrino moves files idle
// for >7 days to the main-PC cold share (HOME_COLD_DIR mount) and moves a
// cold file back once it has been accessed again (lastAccess > coldAt).

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type fileAccessStore struct {
	Files  map[string]int64 `json:"files"`            // logical path -> last access unix
	ColdAt map[string]int64 `json:"coldAt,omitempty"` // logical path -> unix time moved cold
}

func (a *App) accessPath() string { return filepath.Join(a.cfg.DataDir, "file-access.json") }

func (a *App) loadAccess() (fileAccessStore, bool) {
	st := fileAccessStore{Files: map[string]int64{}, ColdAt: map[string]int64{}}
	b, err := os.ReadFile(a.accessPath())
	if err != nil {
		return st, !os.IsNotExist(err)
	}
	var parsed fileAccessStore
	if err := json.Unmarshal(b, &parsed); err != nil {
		// Corrupt record is not fatal: reseeding from mtimes recovers coverage.
		logf("WARNING: file-access.json unreadable (%v); reseeding from file mtimes", err)
		return st, false
	}
	if parsed.Files != nil {
		st.Files = parsed.Files
	}
	if parsed.ColdAt != nil {
		st.ColdAt = parsed.ColdAt
	}
	return st, true
}

func (a *App) saveAccessLocked() error {
	return writeJSONAtomic(a.accessPath(), fileAccessStore{Files: a.accessFiles, ColdAt: a.accessCold})
}

// seedAccessLocked adds missing entries for every regular file under root,
// using the file mtime as the baseline last-access time. Returns changed.
func (a *App) seedAccessLocked(root string, cold bool) bool {
	changed := false
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if strings.HasPrefix(d.Name(), ".") {
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		rel, rerr := filepath.Rel(root, p)
		if rerr != nil {
			return nil
		}
		key := filepath.ToSlash(rel)
		mt := info.ModTime().Unix()
		if _, ok := a.accessFiles[key]; !ok {
			a.accessFiles[key] = mt
			changed = true
		}
		if cold {
			if _, ok := a.accessCold[key]; !ok {
				a.accessCold[key] = mt
				changed = true
			}
		}
		return nil
	})
	return changed
}

// initAccess loads the record and seeds entries for all current files.
func (a *App) initAccess() {
	a.accessMu.Lock()
	defer a.accessMu.Unlock()
	st, intact := a.loadAccess()
	a.accessFiles = st.Files
	a.accessCold = st.ColdAt
	changed := !intact // missing/corrupt record: rewrite the reseeded store
	changed = a.seedAccessLocked(a.cfg.StorageDir, false) || changed
	if a.cfg.ColdDir != "" {
		if _, err := os.Stat(a.cfg.ColdDir); err == nil {
			changed = a.seedAccessLocked(a.cfg.ColdDir, true) || changed
		}
	}
	if changed {
		if err := a.saveAccessLocked(); err != nil {
			logf("WARNING: cannot persist file-access.json: %v", err)
		}
	}
	a.accessLastFlush = time.Now()
}

// touchAccess records an HTTP access to logical path (slash form). Writes are
// debounced to at most one flush per minute — the move job reads the file
// every 15 minutes, so a minute of lag is irrelevant on the Centrino.
func (a *App) touchAccess(logical string) {
	if logical == "" {
		return
	}
	now := time.Now()
	a.accessMu.Lock()
	defer a.accessMu.Unlock()
	if a.accessFiles == nil {
		a.accessFiles = map[string]int64{}
	}
	if a.accessCold == nil {
		a.accessCold = map[string]int64{}
	}
	a.accessFiles[logical] = now.Unix()
	if now.Sub(a.accessLastFlush) >= time.Minute {
		if err := a.saveAccessLocked(); err != nil {
			logf("WARNING: cannot persist file-access.json: %v", err)
			return
		}
		a.accessLastFlush = now
	}
}

// coldPath maps a logical path to its cold-tier location ("" if tiering off).
func (a *App) coldPath(logical string) string {
	if a.cfg.ColdDir == "" || logical == "" {
		return ""
	}
	return filepath.Join(a.cfg.ColdDir, filepath.FromSlash(logical))
}

// serveColdHit handles a request for a file that lives only in the cold
// tier: it stamps the access record (the mover then brings the file back
// to storage) and answers 503 so the client retries once it is back.
// Returns true when the request was handled.
func (a *App) serveColdHit(w http.ResponseWriter, logical string) bool {
	p := a.coldPath(logical)
	if p == "" {
		return false
	}
	if _, err := os.Stat(p); err != nil {
		return false
	}
	a.touchAccess(logical)
	_ = a.flushAccess()
	writeJSON(w, http.StatusServiceUnavailable, map[string]any{
		"error": "This file is in cold storage and is being brought back — try again in a few minutes.",
		"code":  "FILE_IN_COLD_STORAGE",
	})
	return true
}

// flushAccess persists pending touches unconditionally (tests / shutdown).
func (a *App) flushAccess() error {
	a.accessMu.Lock()
	defer a.accessMu.Unlock()
	a.accessLastFlush = time.Now()
	return a.saveAccessLocked()
}
