package main

// HTTP handlers: auth endpoints, admin users/roles/audit, links, status.
// Permission checks run here (server-side) via requirePerm; the UI hiding
// buttons is only cosmetic.

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/skip2/go-qrcode"
)

type ctxKey int

const (
	userCtx ctxKey = iota
	rolesCtx
)

func mustUser(r *http.Request) *User {
	u, _ := r.Context().Value(userCtx).(*User)
	return u
}

func mustRoles(r *http.Request) RolesStore {
	roles, _ := r.Context().Value(rolesCtx).(RolesStore)
	return roles
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	if he, ok := err.(*httpError); ok {
		writeJSON(w, he.status, map[string]any{"error": he.msg, "code": he.code})
		return
	}
	fmt.Fprintf(os.Stderr, "home-server: %v\n", err)
	writeJSON(w, 500, map[string]any{"error": "Internal error.", "code": "INTERNAL"})
}

func notFound(w http.ResponseWriter) {
	writeJSON(w, 404, map[string]any{"error": "Not found.", "code": "NOT_FOUND"})
}

func badJSON(w http.ResponseWriter, err error) {
	writeJSON(w, 400, map[string]any{"error": "Invalid request body.", "code": "BAD_REQUEST", "detail": err.Error()})
	if err != nil {
		_ = err
	}
}

func decodeJSONBody(r *http.Request, v any, limit int64) error {
	b, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return err
	}
	if int64(len(b)) > limit {
		return fmt.Errorf("body too large")
	}
	if len(strings.TrimSpace(string(b))) == 0 {
		return fmt.Errorf("empty body")
	}
	return json.Unmarshal(b, v)
}

func requirePerm(w http.ResponseWriter, user *User, roles RolesStore, perm string) bool {
	if user == nil || !user.hasPerm(roles, perm) {
		writeJSON(w, 403, map[string]any{"error": "You do not have permission for this action.", "code": "FORBIDDEN"})
		return false
	}
	return true
}

/* ------------------------------------------------------------ login attempts */

type attemptRec struct {
	count       int
	firstAt     time.Time
	lockedUntil time.Time
}

// clientIP strips the TCP source port from RemoteAddr. The lockout key
// MUST be IP-based: RemoteAddr is "IP:port" and ports change per connection,
// which made lockout never engage for fresh-connection attackers (exam F-04).
func clientIP(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

func (a *App) lockState(key string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	// Opportunistic sweep so a spray of distinct keys can't grow the map
	// forever on a 2GB box (exam F-14).
	if len(a.attempts) > 1024 {
		for k, rec := range a.attempts {
			if now.Sub(rec.firstAt) > 15*time.Minute {
				delete(a.attempts, k)
			}
		}
	}
	rec, ok := a.attempts[key]
	if !ok {
		return false
	}
	if !rec.lockedUntil.IsZero() && rec.lockedUntil.After(now) {
		return true
	}
	if !rec.lockedUntil.IsZero() || now.Sub(rec.firstAt) > 15*time.Minute {
		delete(a.attempts, key)
	}
	return false
}

func (a *App) recordFailure(key string) { a.recordFailureLimit(key, 5) }

func (a *App) recordFailureLimit(key string, limit int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	rec, ok := a.attempts[key]
	if !ok || now.Sub(rec.firstAt) > 15*time.Minute {
		a.attempts[key] = &attemptRec{count: 1, firstAt: now}
		return
	}
	rec.count++
	if rec.count >= limit {
		rec.lockedUntil = now.Add(15 * time.Minute)
	}
}

func (a *App) clearFailures(key string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.attempts, key)
}

/* ------------------------------------------------------------ auth endpoints */

func (a *App) handleLogin(w http.ResponseWriter, r *http.Request) {
	// Login is exempt from the gate's CSRF header check (no session yet);
	// enforce it here so a cross-site form post can't plant a session (F-23).
	if r.Header.Get("X-Home-App") != "1" {
		writeJSON(w, 403, map[string]any{"error": "Cross-site request rejected.", "code": "CSRF_REJECTED"})
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	uname, err := validateUsername(body.Username)
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": err.Error(), "code": "BAD_REQUEST"})
		return
	}
	if err := validatePassword(body.Password); err != nil {
		writeJSON(w, 400, map[string]any{"error": err.Error(), "code": "BAD_REQUEST"})
		return
	}
	ip := clientIP(r)
	key := ip + "|" + uname
	ipKey := ip + "|*"
	if a.lockState(key) || a.lockState(ipKey) {
		writeJSON(w, 429, map[string]any{"error": "Too many failed attempts. Try again later.", "code": "LOCKED"})
		return
	}
	// Bound concurrent scrypt work: on a 1-core box, parallel verifies queue
	// memory+CPU unbounded (exam F-15).
	select {
	case a.loginSem <- struct{}{}:
		defer func() { <-a.loginSem }()
	case <-time.After(3 * time.Second):
		writeJSON(w, 429, map[string]any{"error": "Sign-in is busy. Try again in a moment.", "code": "LOGIN_BUSY"})
		return
	}
	store, err := a.loadUsers()
	if err != nil {
		writeErr(w, err)
		return
	}
	user := findUser(store, uname)
	snapshotHash := ""
	if user != nil {
		snapshotHash = user.Hash
	}
	ok := false
	if user != nil && !user.Disabled {
		ok = verifyPassword(body.Password, user.Salt, user.Hash)
	} else {
		// constant-shape dummy so unknown/disabled cost the same scrypt work
		verifyPassword(body.Password, strings.Repeat("a", 32), strings.Repeat("b", 128))
	}
	if !ok {
		a.recordFailure(key)
		a.recordFailureLimit(ipKey, 20)
		a.audit(uname, "LOGIN_FAILED", uname, ip+" authenticated=false")
		writeJSON(w, 401, map[string]any{"error": "Invalid username or password.", "code": "BAD_CREDENTIALS"})
		return
	}
	a.clearFailures(key)
	// Re-check inside the lock: a disable/reset landing during verification
	// must not yield a usable session (exam F-12).
	a.mu.Lock()
	s2, err := a.loadUsers()
	if err != nil {
		a.mu.Unlock()
		writeErr(w, err)
		return
	}
	u2 := findUser(s2, uname)
	if u2 == nil || u2.Disabled || u2.Hash != snapshotHash {
		a.mu.Unlock()
		writeJSON(w, 401, map[string]any{"error": "Invalid username or password.", "code": "BAD_CREDENTIALS"})
		return
	}
	u2.LastLoginAt = nowStr()
	// Device enrollment (Android fingerprint unlock): mint a per-device
	// token the app stores encrypted on-device and exchanges (after a
	// local biometric prompt) for a fresh session via /device-login.
	var deviceToken string
	if r.Header.Get("X-Device-Enroll") == "1" {
		if tid, tok := newDeviceToken(); tok != "" {
			deviceToken = tok
			label := r.Header.Get("X-Device-Label")
			if runes := []rune(label); len(runes) > 60 {
				label = string(runes[:60])
			}
			s2.DeviceTokens = append(s2.DeviceTokens, DeviceToken{
				ID: tid, Username: u2.Username, Hash: hashDeviceToken(tok),
				Sv: u2.SessionVersion, Label: label, CreatedAt: nowStr(),
			})
			// Keep at most the 5 newest tokens per user.
			kept := s2.DeviceTokens[:0]
			count := 0
			for i := len(s2.DeviceTokens) - 1; i >= 0; i-- {
				if s2.DeviceTokens[i].Username == u2.Username {
					count++
					if count > 5 {
						continue
					}
				}
				kept = append(kept, s2.DeviceTokens[i])
			}
			for i, j := 0, len(kept)-1; i < j; i, j = i+1, j-1 {
				kept[i], kept[j] = kept[j], kept[i]
			}
			s2.DeviceTokens = kept
		}
	}
	_ = a.saveUsers(s2)
	user = u2
	a.mu.Unlock()
	roles, _ := a.loadRoles()
	a.setSessionCookie(w, r, user.Username, user.SessionVersion)
	a.audit(user.Username, "LOGIN", user.Username, r.RemoteAddr)
	loginResp := map[string]any{
		"ok": true, "username": user.Username, "role": user.Role,
		"mustChangePassword": user.MustChangePassword,
		"permissions":        user.effectivePerms(roles),
	}
	if deviceToken != "" {
		loginResp["deviceToken"] = deviceToken
	}
	writeJSON(w, 200, loginResp)
}

// handleDeviceLogin exchanges a per-device token (issued at password
// login with X-Device-Enroll, stored encrypted on the phone) for a fresh
// session. The Android app calls it only after a successful local
// biometric prompt, which is what makes fingerprint unlock after an
// explicit logout (session cookie already cleared) possible. Logging
// out does not revoke the token; switching user (password login as
// someone else) replaces the enrolled token on that device.
func (a *App) handleDeviceLogin(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("X-Home-App") != "1" {
		writeJSON(w, 403, map[string]any{"error": "Cross-site request rejected.", "code": "CSRF_REJECTED"})
		return
	}
	var body struct {
		Token string `json:"token"`
	}
	if err := decodeJSONBody(r, &body, 4<<10); err != nil {
		badJSON(w, err)
		return
	}
	ip := clientIP(r)
	ipKey := ip + "|*"
	if a.lockState(ipKey) {
		writeJSON(w, 429, map[string]any{"error": "Too many failed attempts. Try again later.", "code": "LOCKED"})
		return
	}
	want := hashDeviceToken(body.Token)
	a.mu.Lock()
	s2, err := a.loadUsers()
	if err != nil {
		a.mu.Unlock()
		writeErr(w, err)
		return
	}
	var dt *DeviceToken
	for i := range s2.DeviceTokens {
		if s2.DeviceTokens[i].Hash == want {
			dt = &s2.DeviceTokens[i]
			break
		}
	}
	fail := func(who string) {
		a.mu.Unlock()
		a.recordFailureLimit(ipKey, 20)
		a.audit(who, "DEVICE_LOGIN_FAILED", who, ip)
		writeJSON(w, 401, map[string]any{"error": "Invalid device token.", "code": "BAD_DEVICE_TOKEN"})
	}
	if dt == nil || body.Token == "" {
		fail("")
		return
	}
	user := findUser(s2, dt.Username)
	if user == nil || user.Disabled || user.SessionVersion != dt.Sv {
		fail(dt.Username)
		return
	}
	dt.LastUsedAt = nowStr()
	_ = a.saveUsers(s2)
	username, role, sv, mustChange := user.Username, user.Role, user.SessionVersion, user.MustChangePassword
	roles, _ := a.loadRoles()
	perms := user.effectivePerms(roles)
	a.mu.Unlock()
	a.setSessionCookie(w, r, username, sv)
	a.audit(username, "DEVICE_LOGIN", username, r.RemoteAddr)
	writeJSON(w, 200, map[string]any{
		"ok": true, "username": username, "role": role,
		"mustChangePassword": mustChange, "permissions": perms,
	})
}

func (a *App) handleLogout(w http.ResponseWriter, r *http.Request) {
	if u := mustUser(r); u != nil {
		// Revoke THIS token server-side (exam F-16) via denylist — other
		// sessions/devices of the same user stay signed in. (sessionVersion
		// bumps remain the password-change/reset “sign out everywhere”.)
		if c, err := r.Cookie(cookieName); err == nil {
			if _, _, pt := a.resolveSession(r); pt != nil {
				a.revokeToken(c.Value, pt.exp)
			}
		}
		a.audit(u.Username, "LOGOUT", u.Username, "session revoked")
	}
	a.clearSessionCookie(w, r)
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (a *App) handleMe(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if user == nil {
		writeJSON(w, 401, map[string]any{"authenticated": false})
		return
	}
	// Sliding renewal: quietly re-issue when <1h remains so an active
	// session doesn't die mid-browse (exam A11).
	if _, _, pt := a.resolveSession(r); pt != nil && pt.exp-time.Now().Unix() < 3600 {
		a.setSessionCookie(w, r, user.Username, user.SessionVersion)
	}
	writeJSON(w, 200, map[string]any{
		"authenticated": true,
		"user":          user.public(roles),
	})
}

func (a *App) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	user := mustUser(r)
	if user == nil {
		writeJSON(w, 401, map[string]any{"error": "Authentication required.", "code": "AUTH_REQUIRED"})
		return
	}
	var body struct {
		Current string `json:"currentPassword"`
		New     string `json:"newPassword"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	if err := validatePassword(body.New); err != nil {
		writeJSON(w, 400, map[string]any{"error": err.Error(), "code": "BAD_REQUEST"})
		return
	}
	// Throttle current-password guesses with the login tracker (exam F-20).
	key := clientIP(r) + "|" + user.Username
	if a.lockState(key) {
		writeJSON(w, 429, map[string]any{"error": "Too many failed attempts. Try again later.", "code": "LOCKED"})
		return
	}
	store, err := a.loadUsers()
	if err != nil {
		writeErr(w, err)
		return
	}
	cur := findUser(store, user.Username)
	if cur == nil || !verifyPassword(body.Current, cur.Salt, cur.Hash) {
		a.recordFailure(key)
		writeJSON(w, 401, map[string]any{"error": "Current password is incorrect.", "code": "BAD_CREDENTIALS"})
		return
	}
	snapshotHash := cur.Hash
	newSalt, newHash, err := hashPassword(body.New) // outside the lock
	if err != nil {
		writeErr(w, err)
		return
	}
	// Compare-and-swap inside the lock (exam F-12/F-11): if an admin reset
	// landed while we verified, the stored hash changed — reject instead of
	// silently clobbering the reset.
	a.mu.Lock()
	fresh, err := a.loadUsers()
	if err != nil {
		a.mu.Unlock()
		writeErr(w, err)
		return
	}
	fu := findUser(fresh, user.Username)
	if fu == nil || fu.Hash != snapshotHash {
		a.mu.Unlock()
		writeJSON(w, 401, map[string]any{"error": "Your password was changed elsewhere. Sign in again.", "code": "BAD_CREDENTIALS"})
		return
	}
	fu.Salt, fu.Hash = newSalt, newHash
	fu.MustChangePassword = false
	fu.UpdatedAt = nowStr()
	fu.SessionVersion++
	if err := a.saveUsers(fresh); err != nil {
		a.mu.Unlock()
		writeErr(w, err)
		return
	}
	updatedSV := fu.SessionVersion
	a.mu.Unlock()
	a.clearFailures(key)
	a.audit(user.Username, "PASSWORD_SET", user.Username, "self-service change")
	a.setSessionCookie(w, r, user.Username, updatedSV)
	writeJSON(w, 200, map[string]any{"ok": true})
}

/* ------------------------------------------------------------ admin: users */

func (a *App) handleListUsers(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "users.manage") {
		return
	}
	store, err := a.loadUsers()
	if err != nil {
		writeErr(w, err)
		return
	}
	out := []publicUser{}
	for _, u := range store.Users {
		out = append(out, u.public(roles))
	}
	writeJSON(w, 200, map[string]any{"users": out, "roles": roleNames, "permissions": allPermissions})
}

type userCreateBody struct {
	Username   string   `json:"username"`
	Password   string   `json:"password"`
	Role       string   `json:"role"`
	ExtraPerms []string `json:"extraPerms"`
	DenyPerms  []string `json:"denyPerms"`
	QuotaMB    int      `json:"quotaMB"`
}

func (a *App) handleCreateUser(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "users.manage") {
		return
	}
	var body userCreateBody
	if err := decodeJSONBody(r, &body, 32<<10); err != nil {
		badJSON(w, err)
		return
	}
	created, err := a.createUser(user.Username, body.Username, body.Password, body.Role, body.ExtraPerms, body.DenyPerms, body.QuotaMB, true)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 201, map[string]any{"ok": true, "user": created.public(roles)})
}

func cloneUsers(users []*User) []*User {
	out := make([]*User, 0, len(users))
	for _, u := range users {
		c := *u
		c.ExtraPerms = append([]string{}, u.ExtraPerms...)
		c.DenyPerms = append([]string{}, u.DenyPerms...)
		out = append(out, &c)
	}
	return out
}

func cloneDeviceTokens(tokens []DeviceToken) []DeviceToken {
	if tokens == nil {
		return nil
	}
	out := make([]DeviceToken, len(tokens))
	copy(out, tokens)
	return out
}

func (a *App) handleUpdateUser(w http.ResponseWriter, r *http.Request) {
	actor, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, actor, roles, "users.manage") {
		return
	}
	target := r.PathValue("username")
	var body struct {
		Role       *string  `json:"role"`
		Disabled   *bool    `json:"disabled"`
		ExtraPerms []string `json:"extraPerms"`
		DenyPerms  []string `json:"denyPerms"`
		QuotaMB    *int     `json:"quotaMB"`
	}
	if err := decodeJSONBody(r, &body, 32<<10); err != nil {
		badJSON(w, err)
		return
	}
	if body.Role != nil && !knownRole(*body.Role) {
		writeJSON(w, 400, map[string]any{"error": "Unknown role.", "code": "BAD_REQUEST"})
		return
	}
	if body.Disabled != nil && *body.Disabled && target == actor.Username {
		writeJSON(w, 400, map[string]any{"error": "You cannot disable your own account.", "code": "SELF_LOCKOUT"})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadUsers()
	if err != nil {
		writeErr(w, err)
		return
	}
	candidate := cloneUsers(store.Users)
	cu := findUser(&UsersStore{Users: candidate}, target)
	if cu == nil {
		writeJSON(w, 404, map[string]any{"error": "User not found.", "code": "NOT_FOUND"})
		return
	}
	// Super-user protection: admin accounts cannot be disabled or demoted.
	if cu.Role == "admin" {
		if body.Disabled != nil && *body.Disabled {
			writeJSON(w, 403, map[string]any{"error": "Admin accounts cannot be disabled.", "code": "ADMIN_PROTECTED"})
			return
		}
		if body.Role != nil && normalizeRole(*body.Role) != "admin" {
			writeJSON(w, 403, map[string]any{"error": "Admin accounts cannot be demoted.", "code": "ADMIN_PROTECTED"})
			return
		}
	}
	details := []string{}
	if body.Role != nil {
		newRole := normalizeRole(*body.Role)
		if cu.Role != newRole {
			details = append(details, fmt.Sprintf("role %s->%s", cu.Role, newRole))
		}
		cu.Role = newRole
	}
	if body.Disabled != nil {
		if cu.Disabled != *body.Disabled {
			details = append(details, fmt.Sprintf("disabled=%v", *body.Disabled))
		}
		cu.Disabled = *body.Disabled
		if *body.Disabled {
			cu.SessionVersion++ // kill live sessions immediately
		}
	}
	if body.ExtraPerms != nil {
		cu.ExtraPerms = filterKnownPerms(body.ExtraPerms)
		details = append(details, "extraPerms updated")
	}
	if body.DenyPerms != nil {
		cu.DenyPerms = filterKnownPerms(body.DenyPerms)
		details = append(details, "denyPerms updated")
	}
	if body.QuotaMB != nil {
		cu.QuotaMB = *body.QuotaMB
		details = append(details, fmt.Sprintf("quotaMB=%d", *body.QuotaMB))
	}
	currentRoles, err := a.loadRoles()
	if err != nil {
		writeErr(w, err)
		return
	}
	if !protectedAdminExists(candidate, currentRoles) {
		writeErr(w, lastAdminErr())
		return
	}
	cu.UpdatedAt = nowStr()
	store.Users = candidate
	if err := a.saveUsers(store); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(actor.Username, "USER_UPDATED", target, strings.Join(details, "; "))
	updated := findUser(store, target)
	writeJSON(w, 200, map[string]any{"ok": true, "user": updated.public(currentRoles)})
}

func (a *App) handleResetUserPassword(w http.ResponseWriter, r *http.Request) {
	actor, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, actor, roles, "users.manage") {
		return
	}
	target := r.PathValue("username")
	var body struct {
		Password string `json:"password"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	updated, err := a.setUserPassword(actor.Username, target, body.Password, true, true)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "user": updated.public(roles)})
}

func (a *App) handleDeleteUser(w http.ResponseWriter, r *http.Request) {
	actor, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, actor, roles, "users.manage") {
		return
	}
	target := r.PathValue("username")
	if target == actor.Username {
		writeJSON(w, 400, map[string]any{"error": "You cannot delete your own account.", "code": "SELF_LOCKOUT"})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadUsers()
	if err != nil {
		writeErr(w, err)
		return
	}
	if findUser(store, target) == nil {
		writeJSON(w, 404, map[string]any{"error": "User not found.", "code": "NOT_FOUND"})
		return
	}
	if tu := findUser(store, target); tu != nil && tu.Role == "admin" {
		writeJSON(w, 403, map[string]any{"error": "Admin accounts cannot be deleted.", "code": "ADMIN_PROTECTED"})
		return
	}
	candidate := []*User{}
	for _, u := range store.Users {
		if u.Username != target {
			cpy := *u
			candidate = append(candidate, &cpy)
		}
	}
	currentRoles, err := a.loadRoles()
	if err != nil {
		writeErr(w, err)
		return
	}
	if !protectedAdminExists(candidate, currentRoles) {
		writeErr(w, lastAdminErr())
		return
	}
	store.Users = candidate
	if err := a.saveUsers(store); err != nil {
		writeErr(w, err)
		return
	}
	// Preserve (never auto-delete) the user's personal files.
	personal := filepath.Join(a.cfg.StorageDir, "personal", target)
	if _, err := os.Stat(personal); err == nil {
		archived := filepath.Join(a.cfg.StorageDir, "personal",
			fmt.Sprintf("_orphaned-%s-%s", target, time.Now().Format("20060102-150405")))
		_ = os.Rename(personal, archived)
	}
	a.appendAudit(actor.Username, "USER_DELETED", target, "personal folder archived if present")
	writeJSON(w, 200, map[string]any{"ok": true})
}

/* ------------------------------------------------------------ admin: roles */

func (a *App) handleGetRoles(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "roles.manage") {
		return
	}
	writeJSON(w, 200, map[string]any{"roles": roles.Roles, "roleNames": roleNames, "permissions": allPermissions})
}

func validateRoleDefs(in map[string]RoleDef) (RolesStore, error) {
	out := RolesStore{Version: 4, Roles: map[string]RoleDef{}}
	// Accept legacy editor/viewer keys and rename them.
	for k, v := range in {
		in[normalizeRole(k)] = v
	}
	if len(in) != len(roleNames) {
		return out, badRequest("Exactly the admin, owner and family roles are required.")
	}
	for _, name := range roleNames {
		def, ok := in[name]
		if !ok {
			return out, badRequest("Missing role: " + name)
		}
		for _, p := range def.Permissions {
			if !knownPermission(p) {
				return out, badRequest("Unknown permission: " + p)
			}
		}
		label := strings.TrimSpace(def.Label)
		if label == "" {
			label = name
		}
		out.Roles[name] = RoleDef{Label: label, Permissions: filterKnownPerms(def.Permissions)}
	}
	return out, nil
}

func (a *App) handleUpdateRoles(w http.ResponseWriter, r *http.Request) {
	actor := mustUser(r)
	if !requirePerm(w, actor, mustRoles(r), "roles.manage") {
		return
	}
	var body struct {
		Roles map[string]RoleDef `json:"roles"`
	}
	if err := decodeJSONBody(r, &body, 64<<10); err != nil {
		badJSON(w, err)
		return
	}
	candidate, err := validateRoleDefs(body.Roles)
	if err != nil {
		writeErr(w, err)
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadUsers()
	if err != nil {
		writeErr(w, err)
		return
	}
	if !protectedAdminExists(store.Users, candidate) {
		writeErr(w, lastAdminErr())
		return
	}
	if err := a.saveRoles(candidate); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(actor.Username, "ROLES_UPDATED", "roles", "permission bundles saved")
	writeJSON(w, 200, map[string]any{"ok": true, "roles": candidate.Roles})
}

func (a *App) handleResetRoles(w http.ResponseWriter, r *http.Request) {
	actor := mustUser(r)
	if !requirePerm(w, actor, mustRoles(r), "roles.manage") {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadUsers()
	if err != nil {
		writeErr(w, err)
		return
	}
	def := defaultRoles()
	if !protectedAdminExists(store.Users, def) {
		writeErr(w, lastAdminErr())
		return
	}
	if err := a.saveRoles(def); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(actor.Username, "ROLES_RESET", "roles", "")
	writeJSON(w, 200, map[string]any{"ok": true, "roles": def.Roles})
}

func (a *App) handleAudit(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "audit.view") {
		return
	}
	q := strings.ToLower(r.URL.Query().Get("q"))
	entries := a.readAudit(500)
	out := []auditEntry{}
	for _, e := range entries {
		if q == "" || strings.Contains(strings.ToLower(e.Actor+" "+e.Action+" "+e.Target+" "+e.Detail), q) {
			out = append(out, e)
		}
		if len(out) >= 200 {
			break
		}
	}
	writeJSON(w, 200, map[string]any{"entries": out})
}

/* ------------------------------------------------------------ links + status */

func (a *App) handleListLinks(w http.ResponseWriter, r *http.Request) {
	links, err := a.loadLinks()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"links": links})
}

func (a *App) handleCreateLink(w http.ResponseWriter, r *http.Request) {
	actor, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, actor, roles, "links.manage") {
		return
	}
	var body Link
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	body.Name = strings.TrimSpace(body.Name)
	body.URL = strings.TrimSpace(body.URL)
	if body.Name == "" {
		writeJSON(w, 400, map[string]any{"error": "Name is required.", "code": "BAD_REQUEST"})
		return
	}
	if err := validLinkURL(body.URL); err != nil {
		writeErr(w, err)
		return
	}
	body.Kind = strings.TrimSpace(body.Kind)
	if body.Kind == "" {
		body.Kind = "link"
	}
	if body.Kind != "link" && body.Kind != "ecosystem" {
		writeJSON(w, 400, map[string]any{"error": "Kind must be link or ecosystem.", "code": "BAD_REQUEST"})
		return
	}
	body.Visibility = strings.ToLower(strings.TrimSpace(body.Visibility))
	if body.Visibility == "" {
		body.Visibility = "all"
	}
	if body.Visibility != "all" && body.Visibility != "admin" {
		writeJSON(w, 400, map[string]any{"error": "Visibility must be all or admin.", "code": "BAD_REQUEST"})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	links, err := a.loadLinks()
	if err != nil {
		writeErr(w, err)
		return
	}
	body.ID = newID()
	body.URL = strings.TrimRight(body.URL, "/")
	links = append(links, body)
	if err := a.saveLinks(links); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(actor.Username, "LINK_CREATED", body.Name, body.URL)
	writeJSON(w, 201, map[string]any{"ok": true, "link": body})
}

func (a *App) handleUpdateLink(w http.ResponseWriter, r *http.Request) {
	actor, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, actor, roles, "links.manage") {
		return
	}
	id := r.PathValue("id")
	var body Link
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	if strings.TrimSpace(body.Name) != "" {
		body.Name = strings.TrimSpace(body.Name)
	}
	if strings.TrimSpace(body.URL) != "" {
		if err := validLinkURL(body.URL); err != nil {
			writeErr(w, err)
			return
		}
		body.URL = strings.TrimRight(strings.TrimSpace(body.URL), "/")
	}
	if v := strings.ToLower(strings.TrimSpace(body.Visibility)); v != "" && v != "all" && v != "admin" {
		writeJSON(w, 400, map[string]any{"error": "Visibility must be all or admin.", "code": "BAD_REQUEST"})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	links, err := a.loadLinks()
	if err != nil {
		writeErr(w, err)
		return
	}
	found := false
	for i := range links {
		if links[i].ID == id {
			found = true
			if body.Name != "" {
				links[i].Name = body.Name
			}
			if body.URL != "" {
				links[i].URL = body.URL
			}
			links[i].Desc = body.Desc
			links[i].Emoji = body.Emoji
			if body.Kind == "link" || body.Kind == "ecosystem" {
				links[i].Kind = body.Kind
			}
			if v := strings.ToLower(strings.TrimSpace(body.Visibility)); v == "all" || v == "admin" {
				links[i].Visibility = v
			}
		}
	}
	if !found {
		writeJSON(w, 404, map[string]any{"error": "Link not found.", "code": "NOT_FOUND"})
		return
	}
	if err := a.saveLinks(links); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(actor.Username, "LINK_UPDATED", id, body.Name)
	writeJSON(w, 200, map[string]any{"ok": true, "links": links})
}

func (a *App) handleDeleteLink(w http.ResponseWriter, r *http.Request) {
	actor, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, actor, roles, "links.manage") {
		return
	}
	id := r.PathValue("id")
	a.mu.Lock()
	defer a.mu.Unlock()
	links, err := a.loadLinks()
	if err != nil {
		writeErr(w, err)
		return
	}
	out := []Link{}
	for _, l := range links {
		if l.ID != id {
			out = append(out, l)
		}
	}
	if len(out) == len(links) {
		writeJSON(w, 404, map[string]any{"error": "Link not found.", "code": "NOT_FOUND"})
		return
	}
	if err := a.saveLinks(out); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(actor.Username, "LINK_DELETED", id, "")
	writeJSON(w, 200, map[string]any{"ok": true})
}

/* ------------------------------------------------------------ Wi-Fi settings */

func (a *App) handleGetWifi(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	canManage := user.hasPerm(roles, "settings.manage")
	if !canManage && !user.hasPerm(roles, "notifications.read") {
		writeJSON(w, 403, map[string]any{"error": "You do not have permission for this action.", "code": "FORBIDDEN"})
		return
	}
	s, err := a.loadWifiSettings()
	if err != nil {
		writeErr(w, err)
		return
	}
	resp := map[string]any{
		"configured": s.SSID != "",
		"ssid":       s.SSID,
		"security":   s.Security,
	}
	if !canManage {
		// Share-only view for signed-in family: network name + security,
		// never the password (the QR image carries it for join purposes).
		writeJSON(w, 200, resp)
		return
	}
	if r.URL.Query().Get("reveal") == "1" {
		resp["password"] = s.Password
	} else if s.SSID != "" && s.Security != "nopass" {
		resp["passwordMasked"] = "••••••••"
	}
	writeJSON(w, 200, resp)
}

func (a *App) handlePutWifi(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "settings.manage") {
		return
	}
	var body WifiSettings
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	body.SSID = strings.TrimSpace(body.SSID)
	switch strings.ToUpper(body.Security) {
	case "", "WPA":
		body.Security = "WPA"
	case "WEP":
		body.Security = "WEP"
	case "NOPASS":
		body.Security = "nopass"
	default:
		writeJSON(w, 400, map[string]any{"error": "Security must be WPA, WEP or nopass.", "code": "BAD_REQUEST"})
		return
	}
	if body.SSID == "" || len(body.SSID) > 32 {
		writeJSON(w, 400, map[string]any{"error": "SSID is required (max 32 characters).", "code": "BAD_REQUEST"})
		return
	}
	if body.Security == "nopass" {
		body.Password = ""
	} else if body.Security == "WPA" && len(body.Password) < 8 {
		writeJSON(w, 400, map[string]any{"error": "WPA password must be at least 8 characters.", "code": "BAD_REQUEST"})
		return
	} else if body.Security == "WEP" && len(body.Password) < 5 {
		writeJSON(w, 400, map[string]any{"error": "WEP password must be at least 5 characters.", "code": "BAD_REQUEST"})
		return
	}
	a.mu.Lock()
	err := a.saveWifiSettings(body)
	a.mu.Unlock()
	if err != nil {
		writeErr(w, err)
		return
	}
	a.audit(user.Username, "WIFI_SETTINGS_UPDATED", body.SSID, "security="+body.Security)
	writeJSON(w, 200, map[string]any{"ok": true, "ssid": body.SSID, "security": body.Security, "configured": true})
}

func (a *App) handleWifiQR(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	// QR is for sharing with household members: any signed-in role with
	// notifications.read may fetch it; settings edit/reveal stays admin-only.
	if !user.hasPerm(roles, "settings.manage") && !user.hasPerm(roles, "notifications.read") {
		writeJSON(w, 403, map[string]any{"error": "You do not have permission for this action.", "code": "FORBIDDEN"})
		return
	}
	s, err := a.loadWifiSettings()
	if err != nil {
		writeErr(w, err)
		return
	}
	if s.SSID == "" {
		writeJSON(w, 404, map[string]any{"error": "Wi-Fi is not configured yet.", "code": "NOT_CONFIGURED"})
		return
	}
	png, err := qrcode.Encode(wifiPayload(s), qrcode.Medium, 512)
	if err != nil {
		writeErr(w, err)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "private, no-store")
	_, _ = w.Write(png)
}

func (a *App) handleGetSysVisibility(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"visibleToAll": a.loadSysVisibility().VisibleToAll})
}

func (a *App) handlePutSysVisibility(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "settings.manage") {
		return
	}
	var body struct {
		VisibleToAll bool `json:"visibleToAll"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	if err := a.saveSysVisibility(SystemVisibility{VisibleToAll: body.VisibleToAll}); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(user.Username, "SYS_VISIBILITY_UPDATED", "server-card", fmt.Sprintf("visibleToAll=%v", body.VisibleToAll))
	writeJSON(w, 200, map[string]any{"ok": true, "visibleToAll": body.VisibleToAll})
}

func (a *App) handleStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"disk":            a.diskStatus(),
		"stats":           a.systemStats(),
		"sysVisibleToAll": a.loadSysVisibility().VisibleToAll,
		"ecosystem":       a.ecosystemOnline(),
		"serverTime":      nowStr(),
		"version":         "0.1.0",
	})
}
