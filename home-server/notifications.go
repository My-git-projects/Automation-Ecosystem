package main

// Broadcast notifications (p5f): admin-authored announcements targeted at
// all users or one role, with per-user read state. Stored in
// data/notifications.json + data/notification-reads.json (atomic writes).

import (
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"
)

type Notification struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Body      string `json:"body"`
	Level     string `json:"level"`    // info | warn | alert
	Audience  string `json:"audience"` // all | admin | editor | viewer
	CreatedBy string `json:"createdBy"`
	CreatedAt string `json:"createdAt"`
	ExpiresAt string `json:"expiresAt,omitempty"` // RFC3339; empty = never
	Read      bool   `json:"read,omitempty"`
	Recipients int   `json:"recipients,omitempty"`
	ReadCount  int   `json:"readCount,omitempty"`
}

type notificationsStore struct {
	Version       int             `json:"version"`
	Notifications []*Notification `json:"notifications"`
}

type notifReadsStore struct {
	ReadBy map[string][]string `json:"readBy"` // notification id -> usernames
}

func (a *App) notificationsPath() string { return a.cfg.DataDir + string(os.PathSeparator) + "notifications.json" }
func (a *App) notifReadsPath() string    { return a.cfg.DataDir + string(os.PathSeparator) + "notification-reads.json" }

func (a *App) loadNotifications() (*notificationsStore, error) {
	var s notificationsStore
	if err := readJSON(a.notificationsPath(), &s); err != nil {
		if os.IsNotExist(err) {
			return &notificationsStore{Version: 1, Notifications: []*Notification{}}, nil
		}
		var bak notificationsStore
		if berr := readJSON(a.notificationsPath()+".bak", &bak); berr != nil {
			return nil, err
		}
		logf("WARNING: notifications store corrupt (%v); recovered from .bak", err)
		s = bak
	}
	if s.Notifications == nil {
		s.Notifications = []*Notification{}
	}
	return &s, nil
}

func (a *App) saveNotifications(s *notificationsStore) error {
	return writeJSONAtomic(a.notificationsPath(), s)
}

func (a *App) loadNotifReads() (*notifReadsStore, error) {
	var s notifReadsStore
	if err := readJSON(a.notifReadsPath(), &s); err != nil {
		if os.IsNotExist(err) {
			return &notifReadsStore{ReadBy: map[string][]string{}}, nil
		}
		return nil, err
	}
	if s.ReadBy == nil {
		s.ReadBy = map[string][]string{}
	}
	return &s, nil
}

func (a *App) saveNotifReads(s *notifReadsStore) error {
	return writeJSONAtomic(a.notifReadsPath(), s)
}

func notifExpired(n *Notification) bool {
	if n.ExpiresAt == "" {
		return false
	}
	t, err := time.Parse(time.RFC3339, n.ExpiresAt)
	return err == nil && time.Now().After(t)
}

func notifAudienceMatches(n *Notification, role string) bool {
	return n.Audience == "all" || n.Audience == role
}

func (a *App) recipientCount(audience string) int {
	store, err := a.loadUsers()
	if err != nil {
		return 0
	}
	count := 0
	for _, u := range store.Users {
		if audience == "all" || u.Role == audience {
			count++
		}
	}
	return count
}

/* ------------------------------------------------------------ live push (SSE) */

// publishNotifications wakes every SSE subscriber with a non-blocking signal;
// clients respond by re-fetching /api/notifications, so the payload is empty.
func (a *App) publishNotifications() {
	a.notifMu.Lock()
	defer a.notifMu.Unlock()
	for ch := range a.notifSubs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (a *App) handleNotificationsStream(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notifications.read") {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, 500, map[string]any{"error": "Streaming unsupported.", "code": "STREAM_UNSUPPORTED"})
		return
	}
	ch := make(chan struct{}, 1)
	a.notifMu.Lock()
	if a.notifSubs == nil {
		a.notifSubs = map[chan struct{}]struct{}{}
	}
	a.notifSubs[ch] = struct{}{}
	a.notifMu.Unlock()
	defer func() {
		a.notifMu.Lock()
		delete(a.notifSubs, ch) // never close: a concurrent publish may still send on it
		a.notifMu.Unlock()
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)
	fmt.Fprint(w, "event: ready\ndata: ok\n\n")
	flusher.Flush()

	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
		case <-ch:
			if _, err := fmt.Fprint(w, "event: changed\ndata: changed\n\n"); err != nil {
				return
			}
		}
		flusher.Flush()
	}
}

/* ------------------------------------------------------------ user-facing */

func (a *App) handleListNotifications(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notifications.read") {
		return
	}
	store, err := a.loadNotifications()
	if err != nil {
		writeErr(w, err)
		return
	}
	reads, err := a.loadNotifReads()
	if err != nil {
		writeErr(w, err)
		return
	}
	out := []*Notification{}
	unread := 0
	for _, n := range store.Notifications {
		if notifExpired(n) || !notifAudienceMatches(n, user.Role) {
			continue
		}
		read := false
		for _, u := range reads.ReadBy[n.ID] {
			if u == user.Username {
				read = true
				break
			}
		}
		cp := *n
		cp.Read = read
		cp.Recipients = 0
		cp.ReadCount = 0
		if !read {
			unread++
		}
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	if len(out) > 50 {
		out = out[:50]
	}
	writeJSON(w, 200, map[string]any{"notifications": out, "unread": unread})
}

func (a *App) handleMarkNotificationRead(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notifications.read") {
		return
	}
	id := r.PathValue("id")
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadNotifications()
	if err != nil {
		writeErr(w, err)
		return
	}
	var target *Notification
	for _, n := range store.Notifications {
		if n.ID == id {
			target = n
			break
		}
	}
	if target == nil || notifExpired(target) || !notifAudienceMatches(target, user.Role) {
		notFound(w)
		return
	}
	reads, err := a.loadNotifReads()
	if err != nil {
		writeErr(w, err)
		return
	}
	for _, u := range reads.ReadBy[id] {
		if u == user.Username {
			writeJSON(w, 200, map[string]any{"ok": true})
			return
		}
	}
	reads.ReadBy[id] = append(reads.ReadBy[id], user.Username)
	if err := a.saveNotifReads(reads); err != nil {
		writeErr(w, err)
		return
	}
	a.publishNotifications()
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (a *App) handleMarkAllNotificationsRead(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notifications.read") {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadNotifications()
	if err != nil {
		writeErr(w, err)
		return
	}
	reads, err := a.loadNotifReads()
	if err != nil {
		writeErr(w, err)
		return
	}
	changed := false
	for _, n := range store.Notifications {
		if notifExpired(n) || !notifAudienceMatches(n, user.Role) {
			continue
		}
		found := false
		for _, u := range reads.ReadBy[n.ID] {
			if u == user.Username {
				found = true
				break
			}
		}
		if !found {
			reads.ReadBy[n.ID] = append(reads.ReadBy[n.ID], user.Username)
			changed = true
		}
	}
	if changed {
		if err := a.saveNotifReads(reads); err != nil {
			writeErr(w, err)
			return
		}
		a.publishNotifications()
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

/* ------------------------------------------------------------ admin */

func (a *App) handleAdminListNotifications(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notifications.manage") {
		return
	}
	store, err := a.loadNotifications()
	if err != nil {
		writeErr(w, err)
		return
	}
	reads, err := a.loadNotifReads()
	if err != nil {
		writeErr(w, err)
		return
	}
	out := []*Notification{}
	for _, n := range store.Notifications {
		cp := *n
		cp.Recipients = a.recipientCount(n.Audience)
		cp.ReadCount = len(reads.ReadBy[n.ID])
		out = append(out, &cp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	writeJSON(w, 200, map[string]any{"notifications": out})
}

func (a *App) handleCreateNotification(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notifications.manage") {
		return
	}
	var body struct {
		Title             string `json:"title"`
		Body              string `json:"body"`
		Level             string `json:"level"`
		Audience          string `json:"audience"`
		ExpiresInHours    int    `json:"expiresInHours"`
	}
	if err := decodeJSONBody(r, &body, 64<<10); err != nil {
		badJSON(w, err)
		return
	}
	title := strings.TrimSpace(body.Title)
	if title == "" || len(title) > 160 {
		writeJSON(w, 400, map[string]any{"error": "Title is required (max 160 characters).", "code": "BAD_REQUEST"})
		return
	}
	if len(body.Body) > 20000 {
		writeJSON(w, 400, map[string]any{"error": "Message is too long (max 20,000 characters).", "code": "BAD_REQUEST"})
		return
	}
	level := strings.ToLower(strings.TrimSpace(body.Level))
	if level == "" {
		level = "info"
	}
	if level != "info" && level != "warn" && level != "alert" {
		writeJSON(w, 400, map[string]any{"error": "Level must be info, warn or alert.", "code": "BAD_REQUEST"})
		return
	}
	audience := strings.ToLower(strings.TrimSpace(body.Audience))
	if audience == "" {
		audience = "all"
	}
	if audience != "all" && audience != "admin" && audience != "editor" && audience != "viewer" {
		writeJSON(w, 400, map[string]any{"error": "Audience must be all, admin, editor or viewer.", "code": "BAD_REQUEST"})
		return
	}
	if body.ExpiresInHours < 0 || body.ExpiresInHours > 24*30 {
		writeJSON(w, 400, map[string]any{"error": "Expiry must be within 30 days (0 = never).", "code": "BAD_REQUEST"})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadNotifications()
	if err != nil {
		writeErr(w, err)
		return
	}
	now := time.Now().UTC()
	n := &Notification{
		ID: newID(), Title: title, Body: body.Body, Level: level, Audience: audience,
		CreatedBy: user.Username, CreatedAt: now.Format(time.RFC3339),
	}
	if body.ExpiresInHours > 0 {
		n.ExpiresAt = now.Add(time.Duration(body.ExpiresInHours) * time.Hour).Format(time.RFC3339)
	}
	store.Notifications = append(store.Notifications, n)
	if err := a.saveNotifications(store); err != nil {
		writeErr(w, err)
		return
	}
	a.publishNotifications()
	a.appendAudit(user.Username, "NOTIFICATION_CREATED", n.ID, "audience="+audience+" level="+level+" title="+title)
	n.Recipients = a.recipientCount(audience)
	writeJSON(w, 201, map[string]any{"ok": true, "notification": n})
}

func (a *App) handleDeleteNotification(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "notifications.manage") {
		return
	}
	id := r.PathValue("id")
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadNotifications()
	if err != nil {
		writeErr(w, err)
		return
	}
	found := false
	rest := []*Notification{}
	for _, n := range store.Notifications {
		if n.ID == id {
			found = true
		} else {
			rest = append(rest, n)
		}
	}
	if !found {
		notFound(w)
		return
	}
	store.Notifications = rest
	if err := a.saveNotifications(store); err != nil {
		writeErr(w, err)
		return
	}
	if reads, err := a.loadNotifReads(); err == nil {
		if _, ok := reads.ReadBy[id]; ok {
			delete(reads.ReadBy, id)
			_ = a.saveNotifReads(reads)
		}
	}
	a.publishNotifications()
	a.appendAudit(user.Username, "NOTIFICATION_DELETED", id, "")
	writeJSON(w, 200, map[string]any{"ok": true})
}
