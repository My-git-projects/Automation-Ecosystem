package main

// Notepad: personal notes (owner-only, even admins cannot read others') and
// shared notes (readable by anyone with notes.read; editing requires
// notes.write; delete = author or admin). Stored in data/notes.json via the
// atomic writer; bodies are never written to the audit log.

import (
	"net/http"
	"os"
	"sort"
	"strings"
)

type Note struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Body      string `json:"body"`
	Scope     string `json:"scope"` // personal | shared
	Owner     string `json:"owner"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
	UpdatedBy string `json:"updatedBy"`
}

type notesStore struct {
	Version int     `json:"version"`
	Notes   []*Note `json:"notes"`
}

func (a *App) notesPath() string { return a.cfg.DataDir + string(os.PathSeparator) + "notes.json" }

func (a *App) loadNotes() (*notesStore, error) {
	var s notesStore
	if err := readJSON(a.notesPath(), &s); err != nil {
		if os.IsNotExist(err) {
			return &notesStore{Version: 1, Notes: []*Note{}}, nil
		}
		// .bak fallback like other stores (exam F-06 pattern)
		var bak notesStore
		if berr := readJSON(a.notesPath()+".bak", &bak); berr != nil {
			return nil, err
		}
		logf("WARNING: notes store corrupt (%v); recovered from notes.json.bak", err)
		s = bak
	}
	if s.Notes == nil {
		s.Notes = []*Note{}
	}
	return &s, nil
}

func (a *App) saveNotes(s *notesStore) error { return writeJSONAtomic(a.notesPath(), s) }

func findNote(s *notesStore, id string) *Note {
	for _, n := range s.Notes {
		if n.ID == id {
			return n
		}
	}
	return nil
}

const (
	maxNoteTitleBytes = 240
	maxNoteBodyBytes  = 200_000
)

func validateNoteInput(title, body, scope string) (string, string, string, error) {
	title = strings.TrimSpace(title)
	scope = strings.TrimSpace(scope)
	if scope == "" {
		scope = "personal"
	}
	if scope != "personal" && scope != "shared" {
		return "", "", "", badRequest("Scope must be personal or shared.")
	}
	if title == "" {
		return "", "", "", badRequest("Title is required.")
	}
	if len(title) > maxNoteTitleBytes {
		return "", "", "", badRequest("Title is too long.")
	}
	if len(body) > maxNoteBodyBytes {
		return "", "", "", badRequest("Note body is too large (max 200 KB).")
	}
	return title, body, scope, nil
}

func (a *App) handleListNotes(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notes.read") {
		return
	}
	scope := r.URL.Query().Get("scope")
	if scope != "shared" {
		scope = "personal"
	}
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	store, err := a.loadNotes()
	if err != nil {
		writeErr(w, err)
		return
	}
	out := []*Note{}
	for _, n := range store.Notes {
		if scope == "personal" {
			if n.Scope != "personal" || n.Owner != user.Username {
				continue
			}
		} else if n.Scope != "shared" {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(n.Title+" "+n.Body), q) {
			continue
		}
		out = append(out, n)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	if len(out) > 200 {
		out = out[:200]
	}
	writeJSON(w, 200, map[string]any{"notes": out})
}

func (a *App) handleCreateNote(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notes.read") {
		return
	}
	var body struct {
		Title string `json:"title"`
		Body  string `json:"body"`
		Scope string `json:"scope"`
	}
	if err := decodeJSONBody(r, &body, 256<<10); err != nil {
		badJSON(w, err)
		return
	}
	title, text, scope, verr := validateNoteInput(body.Title, body.Body, body.Scope)
	if verr != nil {
		writeErr(w, verr)
		return
	}
	if scope == "shared" && !user.hasPerm(roles, "notes.write") {
		writeJSON(w, 403, map[string]any{"error": "You do not have permission to create shared notes.", "code": "FORBIDDEN"})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadNotes()
	if err != nil {
		writeErr(w, err)
		return
	}
	now := nowStr()
	n := &Note{
		ID: newID(), Title: title, Body: text, Scope: scope,
		Owner: user.Username, CreatedAt: now, UpdatedAt: now, UpdatedBy: user.Username,
	}
	store.Notes = append(store.Notes, n)
	if err := a.saveNotes(store); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(user.Username, "NOTE_CREATED", n.ID, "scope="+scope+" title="+title)
	writeJSON(w, 201, map[string]any{"ok": true, "note": n})
}

func (a *App) handleUpdateNote(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notes.read") {
		return
	}
	id := r.PathValue("id")
	var body struct {
		Title string `json:"title"`
		Body  string `json:"body"`
		Scope string `json:"scope"`
	}
	if err := decodeJSONBody(r, &body, 256<<10); err != nil {
		badJSON(w, err)
		return
	}
	title, text, scope, verr := validateNoteInput(body.Title, body.Body, body.Scope)
	if verr != nil {
		writeErr(w, verr)
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadNotes()
	if err != nil {
		writeErr(w, err)
		return
	}
	n := findNote(store, id)
	if n == nil {
		notFound(w)
		return
	}
	// ACL: personal = owner only. Shared = notes.write. Scope changes:
	// personal→shared needs notes.write; shared→personal needs ownership.
	if n.Scope == "personal" && n.Owner != user.Username {
		writeJSON(w, 403, map[string]any{"error": "That note belongs to another user.", "code": "FORBIDDEN"})
		return
	}
	if n.Scope == "shared" && !user.hasPerm(roles, "notes.write") {
		writeJSON(w, 403, map[string]any{"error": "You do not have permission to edit shared notes.", "code": "FORBIDDEN"})
		return
	}
	if scope != n.Scope {
		if scope == "shared" && !user.hasPerm(roles, "notes.write") {
			writeJSON(w, 403, map[string]any{"error": "You do not have permission to share notes.", "code": "FORBIDDEN"})
			return
		}
		if scope == "personal" && n.Owner != user.Username {
			writeJSON(w, 403, map[string]any{"error": "Only the author can make a shared note personal.", "code": "FORBIDDEN"})
			return
		}
	}
	n.Title, n.Body, n.Scope = title, text, scope
	n.UpdatedAt = nowStr()
	n.UpdatedBy = user.Username
	if err := a.saveNotes(store); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(user.Username, "NOTE_UPDATED", n.ID, "scope="+n.Scope+" title="+n.Title)
	writeJSON(w, 200, map[string]any{"ok": true, "note": n})
}

func (a *App) handleDeleteNote(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notes.read") {
		return
	}
	id := r.PathValue("id")
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadNotes()
	if err != nil {
		writeErr(w, err)
		return
	}
	n := findNote(store, id)
	if n == nil {
		notFound(w)
		return
	}
	allowed := false
	if n.Scope == "personal" {
		allowed = n.Owner == user.Username
	} else {
		allowed = n.Owner == user.Username || user.Role == "admin"
	}
	if !allowed {
		writeJSON(w, 403, map[string]any{"error": "You cannot delete this note.", "code": "FORBIDDEN"})
		return
	}
	rest := []*Note{}
	for _, x := range store.Notes {
		if x.ID != id {
			rest = append(rest, x)
		}
	}
	store.Notes = rest
	if err := a.saveNotes(store); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(user.Username, "NOTE_DELETED", n.ID, "scope="+n.Scope+" title="+n.Title)
	writeJSON(w, 200, map[string]any{"ok": true})
}
