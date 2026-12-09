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

func writeJSONAtomic(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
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
	b, err := os.ReadFile(a.auditPath())
	if err != nil {
		return []auditEntry{}
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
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
	ID    string `json:"id"`
	Name  string `json:"name"`
	URL   string `json:"url"`
	Desc  string `json:"desc,omitempty"`
	Kind  string `json:"kind"` // "link" | "ecosystem"
	Emoji string `json:"emoji,omitempty"`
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
	return links, nil
}

func (a *App) saveLinks(links []Link) error { return writeJSONAtomic(a.linksPath(), links) }

func (a *App) seedLinks() {
	links, err := a.loadLinks()
	if err != nil || len(links) > 0 {
		return
	}
	eco := a.cfg.EcoURL
	if eco == "" {
		eco = "http://127.0.0.1:3000"
	}
	_ = a.saveLinks([]Link{{
		ID: "ecosystem", Name: "Automation Ecosystem", URL: strings.TrimRight(eco, "/"),
		Desc: "Command Center on the main PC — opens its login page", Kind: "ecosystem", Emoji: "🧪",
	}})
}

func validLinkURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return badRequest("URL must be a valid http(s) address.")
	}
	return nil
}

/* ------------------------------------------------------------ status */

type ecoStatus struct {
	Online    bool   `json:"online"`
	URL       string `json:"url"`
	CheckedAt string `json:"checkedAt"`
}

// ecoBaseURL prefers the configured ecosystem portal tile URL so editing
// the tile in the UI also retargets the status ping.
func (a *App) ecoBaseURL() string {
	if links, err := a.loadLinks(); err == nil {
		for _, l := range links {
			if l.Kind == "ecosystem" && strings.TrimSpace(l.URL) != "" {
				return strings.TrimRight(l.URL, "/")
			}
		}
	}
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
