package main

// Auth + roles + permissions. Behavioural port of
// dashboard/phase3/server/auth.js (same username/password rules, scrypt
// hashes, HMAC session cookie, lockout) extended with:
//   - roles (admin/editor/viewer) with editable permission bundles
//   - per-user extra/deny permission overrides
//   - disabled accounts, mustChangePassword, sessionVersion revocation
//   - last-admin safeguard on every users/roles mutation
//
// Storage (all under <data>/auth/, gitignored):
//   users.json        [{username,salt,hash,role,extraPerms,denyPerms,
//                       disabled,mustChangePassword,sessionVersion,...}]
//   roles.json        {admin:{permissions:[...]}, editor:{...}, viewer:{...}}
//   .session-secret   random HMAC key

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

func randRead(b []byte) (int, error)     { return rand.Read(b) }
func hexEncode(b []byte) string          { return hex.EncodeToString(b) }
func hexDecode(s string) ([]byte, error) { return hex.DecodeString(s) }
func subtleCompare(a, b []byte) bool     { return subtle.ConstantTimeCompare(a, b) == 1 }

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

/* ------------------------------------------------------------ permissions */

var allPermissions = []string{
	"files.browse",
	"files.download",
	"files.upload",
	"files.create_folder",
	"files.rename",
	"files.move",
	"files.delete",
	"files.restore",
	"files.permanent_delete",
	"files.pin",
	"files.view_others_personal",
	"links.manage",
	"users.manage",
	"roles.manage",
	"audit.view",
	"settings.manage",
	"notes.read",
	"notes.write",
	"notifications.read",
	"notifications.manage",
}

func knownPermission(p string) bool {
	for _, k := range allPermissions {
		if k == p {
			return true
		}
	}
	return false
}

func filterKnownPerms(in []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, p := range in {
		if knownPermission(p) && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return permIndex(out[i]) < permIndex(out[j])
	})
	return out
}

func permIndex(p string) int {
	for i, k := range allPermissions {
		if k == p {
			return i
		}
	}
	return len(allPermissions)
}

var roleNames = []string{"admin", "owner", "family"}

// normalizeRole maps legacy role names (editor/viewer) to the renamed
// owner/family so pre-rename installs keep working.
func normalizeRole(r string) string {
	switch r {
	case "editor":
		return "owner"
	case "viewer":
		return "family"
	default:
		return r
	}
}

func knownRole(r string) bool {
	r = normalizeRole(r)
	for _, k := range roleNames {
		if k == r {
			return true
		}
	}
	return false
}

func defaultRoles() RolesStore {
	owner := []string{"files.browse", "files.download", "files.upload", "files.create_folder", "files.rename", "files.move", "files.delete", "files.restore", "files.pin", "notes.read", "notes.write", "notifications.read"}
	return RolesStore{Version: 4, Roles: map[string]RoleDef{
		"admin":  {Label: "Admin", Permissions: append([]string{}, allPermissions...)},
		"owner":  {Label: "Owner", Permissions: owner},
		"family": {Label: "Family", Permissions: []string{"files.browse", "files.download", "files.pin", "notes.read", "notifications.read"}},
	}}
}

/* ------------------------------------------------------------ validation */

func validateUsername(username string) (string, error) {
	u := strings.TrimSpace(username)
	if len(u) < 5 {
		return "", errors.New("Username must be at least 5 characters.")
	}
	if strings.ContainsAny(u, " \t\r\n") {
		return "", errors.New("Username must not contain spaces.")
	}
	if strings.ContainsAny(u, "/\\") {
		return "", errors.New("Username must not contain slashes.")
	}
	return u, nil
}

func validatePassword(password string) error {
	if password == "" {
		return errors.New("Password is required.")
	}
	if len(password) < 6 {
		return errors.New("Password must be at least 6 characters.")
	}
	for _, ch := range password {
		ok := (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || strings.ContainsRune("!@#$%^&*", ch)
		if !ok {
			return errors.New("Password may only contain letters, numbers, and the special characters !@#$%^&*.")
		}
	}
	if !strings.ContainsAny(password, "0123456789") {
		return errors.New("Password must contain at least one number.")
	}
	if !strings.ContainsAny(password, "!@#$%^&*") {
		return errors.New("Password must contain at least one special character (!@#$%^&*).")
	}
	return nil
}

/* ------------------------------------------------------------ store types */

type User struct {
	Username           string   `json:"username"`
	Salt               string   `json:"salt"`
	Hash               string   `json:"hash"`
	Role               string   `json:"role"`
	ExtraPerms         []string `json:"extraPerms"`
	DenyPerms          []string `json:"denyPerms"`
	Disabled           bool     `json:"disabled"`
	MustChangePassword bool     `json:"mustChangePassword"`
	SessionVersion     int      `json:"sessionVersion"`
	QuotaMB            int      `json:"quotaMB,omitempty"`
	CreatedAt          string   `json:"createdAt"`
	UpdatedAt          string   `json:"updatedAt"`
	LastLoginAt        string   `json:"lastLoginAt,omitempty"`
}

type UsersStore struct {
	Version int     `json:"version"`
	Users   []*User `json:"users"`
	// DeviceTokens are per-device login credentials for the Android
	// fingerprint-unlock flow (hashed at rest, bound to SessionVersion
	// so a password change/reset invalidates them with old sessions).
	DeviceTokens []DeviceToken `json:"deviceTokens,omitempty"`
}

type DeviceToken struct {
	ID         string `json:"id"`
	Username   string `json:"username"`
	Hash       string `json:"hash"`
	Sv         int    `json:"sv"`
	Label      string `json:"label,omitempty"`
	CreatedAt  string `json:"createdAt"`
	LastUsedAt string `json:"lastUsedAt,omitempty"`
}

type RoleDef struct {
	Label       string   `json:"label"`
	Permissions []string `json:"permissions"`
}

type RolesStore struct {
	Version int                `json:"version"`
	Roles   map[string]RoleDef `json:"roles"`
}

type publicUser struct {
	Username           string   `json:"username"`
	Role               string   `json:"role"`
	ExtraPerms         []string `json:"extraPerms"`
	DenyPerms          []string `json:"denyPerms"`
	Disabled           bool     `json:"disabled"`
	MustChangePassword bool     `json:"mustChangePassword"`
	QuotaMB            int      `json:"quotaMB,omitempty"`
	CreatedAt          string   `json:"createdAt"`
	UpdatedAt          string   `json:"updatedAt"`
	LastLoginAt        string   `json:"lastLoginAt,omitempty"`
	Permissions        []string `json:"permissions"`
}

func (u *User) public(roles RolesStore) publicUser {
	return publicUser{
		Username: u.Username, Role: u.Role,
		ExtraPerms: orEmpty(u.ExtraPerms), DenyPerms: orEmpty(u.DenyPerms),
		Disabled: u.Disabled, MustChangePassword: u.MustChangePassword,
		QuotaMB: u.QuotaMB, CreatedAt: u.CreatedAt, UpdatedAt: u.UpdatedAt,
		LastLoginAt: u.LastLoginAt, Permissions: u.effectivePerms(roles),
	}
}

func orEmpty(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func (u *User) effectivePerms(roles RolesStore) []string {
	if u.Disabled {
		return []string{}
	}
	set := map[string]bool{}
	if def, ok := roles.Roles[normalizeRole(u.Role)]; ok {
		for _, p := range def.Permissions {
			set[p] = true
		}
	}
	for _, p := range u.ExtraPerms {
		set[p] = true
	}
	for _, p := range u.DenyPerms {
		delete(set, p)
	}
	out := []string{}
	for _, p := range allPermissions {
		if set[p] {
			out = append(out, p)
		}
	}
	return out
}

func (u *User) hasPerm(roles RolesStore, perm string) bool {
	if u == nil || u.Disabled {
		return false
	}
	for _, p := range u.DenyPerms {
		if p == perm {
			return false
		}
	}
	for _, p := range u.ExtraPerms {
		if p == perm {
			return true
		}
	}
	def, ok := roles.Roles[normalizeRole(u.Role)]
	if !ok {
		return false
	}
	for _, p := range def.Permissions {
		if p == perm {
			return true
		}
	}
	return false
}

/*
Last-admin safeguard: at least one ACTIVE (not disabled) user must keep

	role=admin AND effective users.manage + roles.manage after any change.
*/
func protectedAdminExists(users []*User, roles RolesStore) bool {
	for _, u := range users {
		if u.Disabled || u.Role != "admin" {
			continue
		}
		if u.hasPerm(roles, "users.manage") && u.hasPerm(roles, "roles.manage") {
			return true
		}
	}
	return false
}

var errLastAdmin = errors.New("Operation blocked: at least one active admin with user and role management must remain.")

func findUser(store *UsersStore, username string) *User {
	for _, u := range store.Users {
		if u.Username == username {
			return u
		}
	}
	return nil
}

/* ------------------------------------------------------------ persistence */

func (a *App) authDir() string { return filepath.Join(a.cfg.DataDir, "auth") }

func cloneRoles(r RolesStore) RolesStore {
	out := RolesStore{Version: r.Version, Roles: make(map[string]RoleDef, len(r.Roles))}
	for k, v := range r.Roles {
		out.Roles[k] = RoleDef{Label: v.Label, Permissions: append([]string{}, v.Permissions...)}
	}
	return out
}

func (a *App) loadUsers() (*UsersStore, error) {
	path := filepath.Join(a.authDir(), "users.json")
	stamp := stampOf(path)
	a.cacheMu.RLock()
	if a.usersSnap != nil && a.usersSnapStamp == stamp && stamp.exists {
		snap := a.usersSnap
		a.cacheMu.RUnlock()
		return &UsersStore{Version: snap.Version, Users: cloneUsers(snap.Users), DeviceTokens: cloneDeviceTokens(snap.DeviceTokens)}, nil
	}
	a.cacheMu.RUnlock()
	var s UsersStore
	if err := readJSON(path, &s); err != nil {
		if os.IsNotExist(err) {
			empty := &UsersStore{Version: 2, Users: []*User{}}
			a.cacheMu.Lock()
			a.usersSnap = &UsersStore{Version: 2, Users: []*User{}}
			a.usersSnapStamp = stamp
			a.cacheMu.Unlock()
			return empty, nil
		}
		// Corrupt store: fall back to the .bak kept by writeJSONAtomic
		// instead of locking everyone out silently (exam F-06).
		var bak UsersStore
		if berr := readJSON(path+".bak", &bak); berr != nil {
			logf("ERROR: users store corrupt (%v) and no usable .bak (%v)", err, berr)
			return nil, err
		}
		logf("WARNING: users store corrupt (%v); recovered from users.json.bak", err)
		s = bak
	}
	for _, u := range s.Users {
		u.Role = normalizeRole(u.Role)
	}
	if s.Users == nil {
		s.Users = []*User{}
	}
	a.cacheMu.Lock()
	a.usersSnap = &UsersStore{Version: s.Version, Users: cloneUsers(s.Users), DeviceTokens: cloneDeviceTokens(s.DeviceTokens)}
	a.usersSnapStamp = stamp
	a.cacheMu.Unlock()
	return &s, nil
}

func (a *App) saveUsers(s *UsersStore) error {
	path := filepath.Join(a.authDir(), "users.json")
	if err := writeJSONAtomic(path, s); err != nil {
		return err
	}
	a.cacheMu.Lock()
	a.usersSnap = &UsersStore{Version: s.Version, Users: cloneUsers(s.Users), DeviceTokens: cloneDeviceTokens(s.DeviceTokens)}
	a.usersSnapStamp = stampOf(path)
	a.cacheMu.Unlock()
	return nil
}

func (a *App) loadRoles() (RolesStore, error) {
	path := filepath.Join(a.authDir(), "roles.json")
	stamp := stampOf(path)
	a.cacheMu.RLock()
	if a.rolesSnap != nil && a.rolesSnapStamp == stamp && stamp.exists {
		snap := cloneRoles(*a.rolesSnap)
		a.cacheMu.RUnlock()
		return snap, nil
	}
	a.cacheMu.RUnlock()
	var r RolesStore
	if err := readJSON(path, &r); err != nil {
		if os.IsNotExist(err) {
			return defaultRoles(), nil
		}
		var bak RolesStore
		if berr := readJSON(path+".bak", &bak); berr != nil {
			logf("ERROR: roles store corrupt (%v) and no usable .bak (%v)", err, berr)
			return r, err
		}
		logf("WARNING: roles store corrupt (%v); recovered from roles.json.bak", err)
		r = bak
	}
	// v1→v2 migration (p5e): append the new permissions to stored bundles
	// (settings.manage → admin only; notes.read → all; notes.write →
	// admin+editor) so existing installs don't lose the Wi-Fi card or
	// Notepad. Only missing keys are added; operator removals after this
	// migration (version 2) are respected.
	if r.Version < 2 {
		addPerm := func(role, perm string) {
			def, ok := r.Roles[role]
			if !ok {
				return
			}
			for _, p := range def.Permissions {
				if p == perm {
					return
				}
			}
			def.Permissions = append(def.Permissions, perm)
			r.Roles[role] = def
		}
		if r.Roles != nil {
			addPerm("admin", "settings.manage")
			addPerm("admin", "notes.read")
			addPerm("admin", "notes.write")
			addPerm("editor", "notes.read")
			addPerm("editor", "notes.write")
			addPerm("viewer", "notes.read")
		}
		r.Version = 2
	}
	// v2→v3 migration (p5f broadcasts): notifications.read → all roles,
	// notifications.manage → admin only.
	if r.Version < 3 {
		addPerm := func(role, perm string) {
			def, ok := r.Roles[role]
			if !ok {
				return
			}
			for _, p := range def.Permissions {
				if p == perm {
					return
				}
			}
			def.Permissions = append(def.Permissions, perm)
			r.Roles[role] = def
		}
		if r.Roles != nil {
			addPerm("admin", "notifications.read")
			addPerm("admin", "notifications.manage")
			addPerm("editor", "notifications.read")
			addPerm("viewer", "notifications.read")
		}
		r.Version = 3
	}
	// v3->v4 migration (p5f rename): editor->owner, viewer->family.
	if r.Version < 4 {
		if r.Roles != nil {
			if def, ok := r.Roles["editor"]; ok {
				def.Label = "Owner"
				delete(r.Roles, "editor")
				r.Roles["owner"] = def
			}
			if def, ok := r.Roles["viewer"]; ok {
				def.Label = "Family"
				delete(r.Roles, "viewer")
				r.Roles["family"] = def
			}
		}
		r.Version = 4
	}
	def := defaultRoles()
	if r.Roles == nil {
		r.Roles = def.Roles
	}
	for _, name := range roleNames {
		if _, ok := r.Roles[name]; !ok {
			r.Roles[name] = def.Roles[name]
		}
		r.Roles[name] = RoleDef{Label: r.Roles[name].Label, Permissions: filterKnownPerms(r.Roles[name].Permissions)}
		if r.Roles[name].Label == "" {
			r.Roles[name] = RoleDef{Label: def.Roles[name].Label, Permissions: r.Roles[name].Permissions}
		}
	}
	a.cacheMu.Lock()
	snap := cloneRoles(r)
	a.rolesSnap = &snap
	a.rolesSnapStamp = stamp
	a.cacheMu.Unlock()
	return r, nil
}

func (a *App) saveRoles(r RolesStore) error {
	path := filepath.Join(a.authDir(), "roles.json")
	if err := writeJSONAtomic(path, r); err != nil {
		return err
	}
	a.cacheMu.Lock()
	snap := cloneRoles(r)
	a.rolesSnap = &snap
	a.rolesSnapStamp = stampOf(path)
	a.cacheMu.Unlock()
	return nil
}

func (a *App) loadSecret() (string, error) {
	path := filepath.Join(a.authDir(), ".session-secret")
	if b, err := os.ReadFile(path); err == nil {
		v := strings.TrimSpace(string(b))
		if len(v) >= 32 {
			return v, nil
		}
	}
	if err := os.MkdirAll(a.authDir(), 0o750); err != nil {
		return "", err
	}
	secret := hexEncode(make([]byte, 32))
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	secret = hexEncode(raw)
	if err := os.WriteFile(path, []byte(secret), 0o600); err != nil {
		return "", err
	}
	return secret, nil
}

/* ------------------------------------------------------------ sessions */

const cookieName = "home_session"
const sessionTTL = 12 * time.Hour

type tokenPayload struct {
	U   string `json:"u"`
	Iat int64  `json:"iat"`
	Exp int64  `json:"exp"`
	Sv  int    `json:"sv"`
	J   string `json:"j,omitempty"` // random per-issuance id: makes every login token unique (denylist-safe)
}

func (a *App) signToken(username string, sv int) string {
	now := time.Now()
	p := tokenPayload{U: username, Iat: now.Unix(), Exp: now.Add(sessionTTL).Unix(), Sv: sv, J: newID()}
	raw, _ := json.Marshal(p)
	payload := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, []byte(a.secret))
	mac.Write([]byte(payload))
	return payload + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

type parsedToken struct {
	username string
	sv       int
	exp      int64
	expired  bool
}

func (a *App) parseToken(token string) *parsedToken {
	dot := strings.Index(token, ".")
	if dot <= 0 {
		return nil
	}
	payload, sigPart := token[:dot], token[dot+1:]
	sig, err := base64.RawURLEncoding.DecodeString(sigPart)
	if err != nil {
		return nil
	}
	mac := hmac.New(sha256.New, []byte(a.secret))
	mac.Write([]byte(payload))
	if !hmac.Equal(sig, mac.Sum(nil)) {
		return nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return nil
	}
	var p tokenPayload
	if json.Unmarshal(raw, &p) != nil || p.U == "" || p.Exp == 0 {
		return nil
	}
	now := time.Now().Unix()
	if p.Iat > now+60 { // future-issued token (exam F-24)
		return nil
	}
	if p.Exp-p.Iat > int64(sessionTTL/time.Second)+300 {
		return nil
	}
	return &parsedToken{username: p.U, sv: p.Sv, exp: p.Exp, expired: p.Exp < now}
}

func (a *App) setSessionCookie(w http.ResponseWriter, r *http.Request, username string, sv int) {
	// X-Forwarded-Proto is only trusted when the operator explicitly puts
	// the server behind a proxy (HOME_TRUST_PROXY=1); a direct client can
	// spoof it (exam F-23).
	secure := ""
	if r.TLS != nil || (os.Getenv("HOME_TRUST_PROXY") == "1" && r.Header.Get("X-Forwarded-Proto") == "https") {
		secure = "; Secure"
	}
	http.SetCookie(w, &http.Cookie{
		Name: cookieName, Value: a.signToken(username, sv),
		Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode,
		MaxAge: int(sessionTTL.Seconds()), Secure: secure == "; Secure",
	})
}

func (a *App) clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name: cookieName, Value: "", Path: "/", HttpOnly: true,
		SameSite: http.SameSiteLaxMode, MaxAge: -1,
	})
}

/*
resolveSession returns the live user for a valid, unexpired,

	version-matching cookie. Disabled users (and stale sessionVersion)
	resolve to nil — that is what makes admin disable/reset immediate.
*/
func tokenHash(token string) string {
	h := sha256.Sum256([]byte(token))
	return hexEncode(h[:])
}

func newDeviceToken() (id, token string) {
	id = newID()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return id, ""
	}
	return id, "hdt_" + base64.RawURLEncoding.EncodeToString(b)
}

func hashDeviceToken(token string) string { return tokenHash(token) }

func (a *App) revokeToken(token string, exp int64) {
	a.revokeMu.Lock()
	defer a.revokeMu.Unlock()
	if len(a.revoked) > 1024 {
		now := time.Now().Unix()
		for k, e := range a.revoked {
			if e < now {
				delete(a.revoked, k)
			}
		}
	}
	a.revoked[tokenHash(token)] = exp
}

func (a *App) tokenRevoked(token string) bool {
	a.revokeMu.Lock()
	defer a.revokeMu.Unlock()
	exp, ok := a.revoked[tokenHash(token)]
	return ok && exp >= time.Now().Unix()
}

func (a *App) resolveSession(r *http.Request) (*User, RolesStore, *parsedToken) {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return nil, RolesStore{}, nil
	}
	if a.tokenRevoked(c.Value) {
		return nil, RolesStore{}, nil
	}
	pt := a.parseToken(c.Value)
	if pt == nil || pt.expired {
		return nil, RolesStore{}, nil
	}
	store, err := a.loadUsers()
	if err != nil {
		return nil, RolesStore{}, nil
	}
	u := findUser(store, pt.username)
	if u == nil || u.Disabled || pt.sv != u.SessionVersion {
		return nil, RolesStore{}, nil
	}
	roles, err := a.loadRoles()
	if err != nil {
		return nil, RolesStore{}, nil
	}
	return u, roles, pt
}

/* ------------------------------------------------------------ user ops
   Shared by HTTP handlers and the CLI. Each returns a typed error the
   handlers map to HTTP codes.                                          */

type httpError struct {
	status int
	msg    string
	code   string
}

func (e *httpError) Error() string { return e.msg }

func badRequest(msg string) error     { return &httpError{400, msg, "BAD_REQUEST"} }
func forbidden(msg string) error      { return &httpError{403, msg, "FORBIDDEN"} }
func conflict(msg, code string) error { return &httpError{409, msg, code} }
func lastAdminErr() error             { return conflict(errLastAdmin.Error(), "LAST_ADMIN_PROTECTED") }

func nowStr() string { return time.Now().UTC().Format(time.RFC3339) }

func (a *App) createUser(actor, username, password, role string, extra, deny []string, quotaMB int, mustChange bool) (*User, error) {
	uname, err := validateUsername(username)
	if err != nil {
		return nil, badRequest(err.Error())
	}
	if err := validatePassword(password); err != nil {
		return nil, badRequest(err.Error())
	}
	role = normalizeRole(role)
	if !knownRole(role) {
		return nil, badRequest("Unknown role.")
	}
	// Hash BEFORE the lock: scrypt is the expensive part and must not block
	// every other mu holder on a 1-core box (exam F-13).
	salt, hash, err := hashPassword(password)
	if err != nil {
		return nil, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadUsers()
	if err != nil {
		return nil, err
	}
	if findUser(store, uname) != nil {
		return nil, conflict(fmt.Sprintf("User %q already exists.", uname), "USER_EXISTS")
	}
	now := nowStr()
	u := &User{
		Username: uname, Salt: salt, Hash: hash, Role: role,
		ExtraPerms: filterKnownPerms(extra), DenyPerms: filterKnownPerms(deny),
		MustChangePassword: mustChange, SessionVersion: 1, QuotaMB: quotaMB,
		CreatedAt: now, UpdatedAt: now,
	}
	candidate := append(append([]*User{}, store.Users...), u)
	roles, err := a.loadRoles()
	if err != nil {
		return nil, err
	}
	if !protectedAdminExists(candidate, roles) && len(candidate) > 0 {
		// Creating the very first user in any role is allowed (bootstrap);
		// the safeguard only bites once a protected admin exists to lose.
		if protectedAdminExists(store.Users, roles) {
			return nil, lastAdminErr()
		}
	}
	store.Users = candidate
	if err := a.saveUsers(store); err != nil {
		return nil, err
	}
	_ = os.MkdirAll(filepath.Join(a.cfg.StorageDir, "personal", uname), 0o750)
	a.auditLocked(actor, "USER_CREATED", uname, "role="+role)
	return u, nil
}

func (a *App) setUserPassword(actor, username, password string, mustChange bool, bumpSession bool) (*User, error) {
	if err := validatePassword(password); err != nil {
		return nil, badRequest(err.Error())
	}
	salt, hash, err := hashPassword(password) // outside the lock (exam F-13)
	if err != nil {
		return nil, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	store, err := a.loadUsers()
	if err != nil {
		return nil, err
	}
	u := findUser(store, username)
	if u == nil {
		return nil, &httpError{404, "User not found.", "NOT_FOUND"}
	}
	u.Salt, u.Hash = salt, hash
	u.MustChangePassword = mustChange
	u.UpdatedAt = nowStr()
	if bumpSession {
		u.SessionVersion++
	}
	if err := a.saveUsers(store); err != nil {
		return nil, err
	}
	a.auditLocked(actor, "PASSWORD_SET", username, fmt.Sprintf("mustChange=%v", mustChange))
	return u, nil
}
