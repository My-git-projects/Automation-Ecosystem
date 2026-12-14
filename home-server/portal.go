package main

// JSON persistence helpers, audit log, portal links and system status
// (disk + Automation Ecosystem reachability ping).

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func readJSON(path string, v any) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(b))) == 0 {
		return fmt.Errorf("empty json file: %s", path)
	}
	return json.Unmarshal(b, v)
}

type fileStamp struct {
	mod    int64
	size   int64
	exists bool
}

func stampOf(path string) fileStamp {
	info, err := os.Stat(path)
	if err != nil {
		return fileStamp{}
	}
	return fileStamp{mod: info.ModTime().UnixNano(), size: info.Size(), exists: true}
}

func syncDir(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = d.Sync()
	d.Close()
}

func writeJSONAtomic(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	// Unique tmp name: CLI and server processes can't collide (exam F-22).
	tmp := fmt.Sprintf("%s.tmp-%d-%s", path, os.Getpid(), newID())
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	// Keep the previous version as .bak before replacing (exam F-06): a
	// corrupt store can be recovered instead of locking everyone out.
	if prev, err := os.ReadFile(path); err == nil {
		_ = os.WriteFile(path+".bak", prev, 0o600)
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	syncDir(filepath.Dir(path))
	return nil
}

// sweepOrphanTemps removes upload/JSON temp files left by a killed previous
// process. Safe at startup: a running server's in-flight temps belong to a
// live process that would conflict with this instance anyway.
func (a *App) sweepOrphanTemps() {
	removed := 0
	sweep := func(root string, match func(name string) bool) {
		_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
			if err == nil && !d.IsDir() && match(d.Name()) {
				if os.Remove(p) == nil {
					removed++
				}
			}
			return nil
		})
	}
	sweep(a.cfg.StorageDir, func(n string) bool {
		return strings.HasPrefix(n, ".upload-") && strings.HasSuffix(n, ".part")
	})
	sweep(a.cfg.DataDir, func(n string) bool { return strings.Contains(n, ".tmp-") || strings.HasSuffix(n, ".tmp") })
	if removed > 0 {
		logf("swept %d orphan temp files at startup", removed)
	}
}

/* ------------------------------------------------------------ audit */

type auditEntry struct {
	TS     string `json:"ts"`
	Actor  string `json:"actor"`
	Action string `json:"action"`
	Target string `json:"target"`
	Detail string `json:"detail,omitempty"`
}

func (a *App) auditPath() string { return filepath.Join(a.cfg.DataDir, "audit.log") }

// auditLocked appends one JSON line. Caller usually holds a.mu; it is also
// safe standalone for login events (serialized by a.auditMu).
func (a *App) auditLocked(actor, action, target, detail string) {
	a.auditMu.Lock()
	defer a.auditMu.Unlock()
	a.appendAudit(actor, action, target, detail)
}

func (a *App) audit(actor, action, target, detail string) {
	a.auditMu.Lock()
	defer a.auditMu.Unlock()
	a.appendAudit(actor, action, target, detail)
}

func (a *App) appendAudit(actor, action, target, detail string) {
	_ = os.MkdirAll(a.cfg.DataDir, 0o750)
	e := auditEntry{TS: nowStr(), Actor: actor, Action: action, Target: target, Detail: detail}
	b, _ := json.Marshal(e)
	f, err := os.OpenFile(a.auditPath(), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o640)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.Write(append(b, '\n'))
}

func (a *App) readAudit(limit int) []auditEntry {
	// Tail-read: only the last 4MB is parsed (exam F-14); the UI shows the
	// newest entries anyway.
	f, err := os.Open(a.auditPath())
	if err != nil {
		return []auditEntry{}
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return []auditEntry{}
	}
	const tailBytes = 4 << 20
	start := int64(0)
	if info.Size() > tailBytes {
		start = info.Size() - tailBytes
	}
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return []auditEntry{}
	}
	b, err := io.ReadAll(f)
	if err != nil && len(b) == 0 {
		return []auditEntry{}
	}
	text := string(b)
	if start > 0 {
		// drop the partial first line
		if nl := strings.Index(text, "\n"); nl >= 0 {
			text = text[nl+1:]
		}
	}
	lines := strings.Split(strings.TrimSpace(text), "\n")
	out := []auditEntry{}
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var e auditEntry
		if json.Unmarshal([]byte(line), &e) == nil {
			out = append(out, e)
		}
	}
	// newest first
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

/* ------------------------------------------------------------ links */

type Link struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	URL        string `json:"url"`
	Desc       string `json:"desc,omitempty"`
	Kind       string `json:"kind"` // "link" | "ecosystem"
	Emoji      string `json:"emoji,omitempty"`
	Visibility string `json:"visibility,omitempty"` // ""|all = everyone signed in; admin = settings.manage only
}

func (a *App) linksPath() string { return filepath.Join(a.cfg.DataDir, "links.json") }

func (a *App) loadLinks() ([]Link, error) {
	var links []Link
	if err := readJSON(a.linksPath(), &links); err != nil {
		if os.IsNotExist(err) {
			return []Link{}, nil
		}
		return nil, err
	}
	if links == nil {
		links = []Link{}
	}
	// Migration (p5f-2): the seeded Router Admin tile is admin-only.
	for i := range links {
		if links[i].Visibility == "" && links[i].Name == "Router Admin" {
			links[i].Visibility = "admin"
		}
	}
	return links, nil
}

func (a *App) saveLinks(links []Link) error { return writeJSONAtomic(a.linksPath(), links) }

func (a *App) seedLinks() {
	links, err := a.loadLinks()
	if err != nil {
		return
	}
	changed := false
	hasEco, hasRouter := false, false
	for i := range links {
		if links[i].Kind == "ecosystem" {
			hasEco = true
		}
		if links[i].Name == "Router Admin" {
			hasRouter = true
			if links[i].Visibility != "admin" {
				links[i].Visibility = "admin"
				changed = true
			}
		}
	}
	if !hasEco {
		eco := a.cfg.EcoURL
		if eco == "" {
			eco = "http://127.0.0.1:3000"
		}
		links = append([]Link{{
			ID: "ecosystem", Name: "Automation Ecosystem", URL: strings.TrimRight(eco, "/"),
			Desc: "Command Center on the main PC — opens its login page", Kind: "ecosystem", Emoji: "🧪",
		}}, links...)
		changed = true
	}
	if !hasRouter {
		links = append(links, Link{
			ID: "router-admin", Name: "Router Admin", URL: "http://192.168.10.1",
			Desc: "Home router admin portal", Kind: "link", Emoji: "🛜", Visibility: "admin",
		})
		changed = true
	}
	if changed {
		_ = a.saveLinks(links)
	}
}
func validLinkURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return badRequest("URL must be a valid http(s) address without embedded credentials.")
	}
	return nil
}

/* ------------------------------------------------------------ status */

type ecoStatus struct {
	Online    bool   `json:"online"`
	URL       string `json:"url"`
	CheckedAt string `json:"checkedAt"`
}

// ecoBaseURL is pinned to the operator-configured HOME_ECO_URL (exam F-22):
// the editable portal tile must not become a server-side SSRF oracle. The
// tile URL in the UI still controls where the *browser* is sent on click.
func (a *App) ecoBaseURL() string {
	if a.cfg.EcoURL != "" {
		return strings.TrimRight(a.cfg.EcoURL, "/")
	}
	return "http://127.0.0.1:3000"
}

func (a *App) ecosystemOnline() ecoStatus {
	a.ecoMu.Lock()
	defer a.ecoMu.Unlock()
	now := time.Now()
	if a.ecoCache != nil && now.Sub(a.ecoCacheAt) < 10*time.Second {
		return *a.ecoCache
	}
	base := strings.TrimRight(a.ecoBaseURL(), "/")
	st := ecoStatus{Online: false, URL: base, CheckedAt: now.UTC().Format(time.RFC3339)}
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(base + "/api/health")
	if err == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		st.Online = resp.StatusCode >= 200 && resp.StatusCode < 300
	}
	a.ecoCache = &st
	a.ecoCacheAt = now
	return st
}

type diskStatus struct {
	TotalBytes int64 `json:"totalBytes"`
	FreeBytes  int64 `json:"freeBytes"`
	UsedBytes  int64 `json:"usedBytes"`
	Percent    int   `json:"percent"`
	Known      bool  `json:"known"`
}

/* ------------------------------------------------------------ Wi-Fi settings */

type WifiSettings struct {
	SSID     string `json:"ssid"`
	Password string `json:"password"`
	Security string `json:"security"` // WPA | WEP | nopass
}

func (a *App) settingsPath() string { return filepath.Join(a.cfg.DataDir, "settings.json") }

func (a *App) loadWifiSettings() (WifiSettings, error) {
	var s WifiSettings
	if err := readJSON(a.settingsPath(), &s); err != nil {
		if os.IsNotExist(err) {
			return WifiSettings{Security: "WPA"}, nil
		}
		return s, err
	}
	if s.Security == "" {
		s.Security = "WPA"
	}
	return s, nil
}

func (a *App) saveWifiSettings(s WifiSettings) error {
	return writeJSONAtomic(a.settingsPath(), s)
}

// SystemVisibility controls whether the Overview server monitor + activity
// card is shown to non-admin users. Default: admins only.
type SystemVisibility struct {
	VisibleToAll bool `json:"visibleToAll"`
}

func (a *App) sysVisibilityPath() string { return filepath.Join(a.cfg.DataDir, "sys-visibility.json") }

func (a *App) loadSysVisibility() SystemVisibility {
	var v SystemVisibility
	if err := readJSON(a.sysVisibilityPath(), &v); err != nil {
		return SystemVisibility{}
	}
	return v
}

func (a *App) saveSysVisibility(v SystemVisibility) error {
	return writeJSONAtomic(a.sysVisibilityPath(), v)
}

// wifiPayload builds the standard WIFI: QR string (ZXing format). Field
// values escape \, ;, ,, " and : with a backslash.
func wifiPayload(s WifiSettings) string {
	esc := func(v string) string {
		r := strings.NewReplacer(`\`, `\\`, `;`, `\;`, `,`, `\,`, `"`, `\"`, `:`, `\:`)
		return r.Replace(v)
	}
	sec := s.Security
	if sec == "" {
		sec = "WPA"
	}
	if sec == "nopass" {
		return "WIFI:T:nopass;S:" + esc(s.SSID) + ";;"
	}
	return "WIFI:T:" + sec + ";S:" + esc(s.SSID) + ";P:" + esc(s.Password) + ";;"
}

func (a *App) diskStatus() diskStatus {
	total, free, err := diskFreeBytes(a.cfg.StorageDir)
	if err != nil || total <= 0 {
		return diskStatus{Known: false}
	}
	used := total - free
	pct := 0
	if total > 0 {
		pct = int(used * 100 / total)
	}
	return diskStatus{TotalBytes: total, FreeBytes: free, UsedBytes: used, Percent: pct, Known: true}
}
