package main

// File manager: logical paths over the storage root.
//   photos/… videos/… docs/… shared/…      family areas (all signed-in users)
//   personal/<username>/…                  owner + admin-permission only
// Streaming upload/download, lazy thumbnail/preview cache (single worker
// mutex, LRU-capped), trash with restore, favorites + recently viewed.

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"io/fs"
	"mime/multipart"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

var areaNames = []string{"photos", "videos", "docs", "shared"}

func isArea(s string) bool {
	for _, a := range areaNames {
		if s == a {
			return true
		}
	}
	return false
}

func cleanLogical(p string) (string, error) {
	p = strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	p = strings.Trim(p, "/")
	if p == "" || p == "." {
		return "", nil
	}
	c := path.Clean(p)
	if c == ".." || strings.HasPrefix(c, "../") || strings.HasPrefix(c, "/") {
		return "", badRequest("Invalid path.")
	}
	for _, seg := range strings.Split(c, "/") {
		if seg == ".." || strings.HasPrefix(seg, ".") {
			return "", badRequest("Invalid path.")
		}
	}
	return c, nil
}

// canonicalAbs resolves symlinks in the existing ancestor chain of abs and
// re-appends any non-existent tail. Used to detect storage escapes (exam F-09).
func (a *App) canonicalAbs(abs string) (string, error) {
	root := a.storageRootEval
	if root == "" {
		root = a.cfg.StorageDir
	}
	var suffix []string
	cur := abs
	for {
		if eval, err := filepath.EvalSymlinks(cur); err == nil {
			parts := append([]string{eval}, suffix...)
			// suffix was built tail-first; reverse it
			for i, j := 1, len(parts)-1; i < j; i, j = i+1, j-1 {
				parts[i], parts[j] = parts[j], parts[i]
			}
			return filepath.Join(parts...), nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", fmt.Errorf("cannot resolve path")
		}
		suffix = append(suffix, filepath.Base(cur))
		cur = parent
	}
}

func withinRoot(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// resolveLogical maps a logical path to an absolute path, enforcing the
// personal-folder ACL. write=true applies the stricter rule that another
// user's personal folder is read-only for non-admins even when granted
// files.view_others_personal (exam F-10). Symlink escapes are rejected and
// the canonical (post-symlink) location is ACL-checked too (exam F-09).
func (a *App) resolveLogical(user *User, roles RolesStore, logical string, write bool) (string, string, error) {
	c, err := cleanLogical(logical)
	if err != nil {
		return "", "", err
	}
	if c == "" {
		return a.cfg.StorageDir, "", nil
	}
	parts := strings.Split(c, "/")
	var abs string
	switch {
	case parts[0] == "personal":
		if len(parts) < 2 {
			if write {
				return "", "", forbidden("The personal root is read-only.")
			}
			return filepath.Join(a.cfg.StorageDir, "personal"), c, nil
		}
		owner := parts[1]
		if owner != user.Username {
			if !user.hasPerm(roles, "files.view_others_personal") {
				return "", "", forbidden("That personal folder belongs to another user.")
			}
			if write && user.Role != "admin" {
				return "", "", forbidden("That personal folder is read-only for you.")
			}
		}
		rest := append([]string{}, parts[2:]...)
		elems := append([]string{a.cfg.StorageDir, "personal", owner}, rest...)
		abs = filepath.Join(elems...)
	case isArea(parts[0]):
		elems := append([]string{a.cfg.StorageDir, parts[0]}, parts[1:]...)
		abs = filepath.Join(elems...)
	default:
		return "", "", &httpError{404, "Folder not found.", "NOT_FOUND"}
	}
	// Symlink containment + canonical ACL re-check.
	root := a.storageRootEval
	if root == "" {
		root = a.cfg.StorageDir
	}
	canonAbs, cerr := a.canonicalAbs(abs)
	if cerr != nil || !withinRoot(root, canonAbs) {
		return "", "", forbidden("Path escapes the storage area.")
	}
	if rel, rerr := filepath.Rel(root, canonAbs); rerr == nil {
		canonLogical := filepath.ToSlash(rel)
		if canonLogical == "." {
			canonLogical = ""
		}
		if canonLogical != c && canonLogical != "" {
			cp := strings.Split(canonLogical, "/")
			if cp[0] == "personal" && len(cp) >= 2 && cp[1] != user.Username {
				if !user.hasPerm(roles, "files.view_others_personal") {
					return "", "", forbidden("That personal folder belongs to another user.")
				}
				if write && user.Role != "admin" {
					return "", "", forbidden("That personal folder is read-only for you.")
				}
			}
		}
	}
	return abs, c, nil
}

func logicalParent(p string) string {
	d := path.Dir(strings.Trim(p, "/"))
	if d == "." {
		return ""
	}
	return d
}

func logicalBase(p string) string { return path.Base(strings.Trim(p, "/")) }

type fileEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	Type    string `json:"type"` // dir | file
	Size    int64  `json:"size"`
	ModTime string `json:"modTime"`
	Thumb   string `json:"thumb,omitempty"`
}

func entryFor(abs, logical string, info os.FileInfo) fileEntry {
	typ := "file"
	if info.IsDir() {
		typ = "dir"
	}
	e := fileEntry{Name: info.Name(), Path: logical, Type: typ, Size: info.Size(), ModTime: info.ModTime().UTC().Format(time.RFC3339)}
	if wantThumb(info.Name()) {
		e.Thumb = "/api/files/thumb?path=" + urlQueryEscape(logical) + "&size=thumb"
	}
	return e
}

func urlQueryEscape(s string) string {
	r := strings.NewReplacer(" ", "%20", "&", "%26", "#", "%23", "?", "%3F", "+", "%2B")
	return r.Replace(s)
}

func wantThumb(name string) bool {
	ext := strings.ToLower(filepath.Ext(name))
	switch ext {
	case ".jpg", ".jpeg", ".png", ".gif", ".webp":
		return true
	}
	return false
}

func isImageFile(name string) bool { return wantThumb(name) }

func sortEntries(entries []fileEntry) {
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Type != entries[j].Type {
			return entries[i].Type == "dir"
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
}

/* ------------------------------------------------------------ listing */

func (a *App) handleListFiles(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.browse") {
		return
	}
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	logical := r.URL.Query().Get("path")

	if q != "" {
		entries := a.searchFiles(user, roles, logical, q)
		writeJSON(w, 200, map[string]any{"path": logical, "entries": entries, "total": len(entries)})
		return
	}

	if cleanLogicalOrEmpty(logical) == "" {
		entries := []fileEntry{}
		for _, area := range areaNames {
			abs := filepath.Join(a.cfg.StorageDir, area)
			if info, err := os.Stat(abs); err == nil && info.IsDir() {
				entries = append(entries, entryFor(abs, area, info))
			}
		}
		entries = append(entries, fileEntry{
			Name: "personal", Path: "personal", Type: "dir",
			ModTime: time.Now().UTC().Format(time.RFC3339),
		})
		writeJSON(w, 200, map[string]any{"path": "", "entries": entries})
		return
	}

	if cleanLogicalOrEmpty(logical) == "personal" {
		entries := []fileEntry{}
		base := filepath.Join(a.cfg.StorageDir, "personal")
		items, _ := os.ReadDir(base)
		for _, it := range items {
			if !it.IsDir() || strings.HasPrefix(it.Name(), ".") || strings.HasPrefix(it.Name(), "_orphaned-") {
				continue
			}
			if it.Name() != user.Username && !user.hasPerm(roles, "files.view_others_personal") {
				continue
			}
			info, err := it.Info()
			if err == nil {
				entries = append(entries, entryFor(filepath.Join(base, it.Name()), "personal/"+it.Name(), info))
			}
		}
		sortEntries(entries)
		writeJSON(w, 200, map[string]any{"path": "personal", "entries": entries})
		return
	}

	abs, canon, err := a.resolveLogical(user, roles, logical, false)
	if err != nil {
		writeErr(w, err)
		return
	}
	info, err := os.Stat(abs)
	if err != nil {
		notFound(w)
		return
	}
	if !info.IsDir() {
		writeJSON(w, 200, map[string]any{"path": canon, "entries": []fileEntry{entryFor(abs, canon, info)}})
		return
	}
	items, err := os.ReadDir(abs)
	if err != nil {
		writeErr(w, err)
		return
	}
	entries := []fileEntry{}
	for _, it := range items {
		name := it.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		fi, err := it.Info()
		if err != nil {
			continue
		}
		entries = append(entries, entryFor(filepath.Join(abs, name), joinLogical(canon, name), fi))
	}
	sortEntries(entries)
	total := len(entries)
	// Server-side pagination: ?limit=1..500 (default 500) &offset=N.
	// The SPA pages 15 at a time; older clients still get the first 500.
	limit := 500
	if v := strings.TrimSpace(r.URL.Query().Get("limit")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= 500 {
			limit = n
		}
	}
	offset := 0
	if v := strings.TrimSpace(r.URL.Query().Get("offset")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			offset = n
		}
	}
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	page := entries[offset:end]
	// Prewarm thumbs for the page being served plus the next page, so paging
	// through older files does not wait on cold generation. Previously this
	// queued 1280px previews for the first 40 directory entries regardless of
	// the requested page: older pages got nothing, and the previews starved
	// the visible page's thumbs on the 2-worker pool. Previews now generate
	// on demand (the preview modal shows the 320px thumb first anyway).
	var prewarmPaths []string
	prewarmEnd := end + limit
	if prewarmEnd > total {
		prewarmEnd = total
	}
	for _, e := range entries[offset:prewarmEnd] {
		if e.Type == "dir" || !wantThumb(e.Name) || strings.EqualFold(filepath.Ext(e.Name), ".webp") {
			continue
		}
		prewarmPaths = append(prewarmPaths, filepath.Join(abs, e.Name))
		if len(prewarmPaths) >= 60 {
			break
		}
	}
	a.queuePrewarm(prewarmPaths)
	writeJSON(w, 200, map[string]any{"path": canon, "entries": page, "total": total, "truncated": total > 500})
}

func cleanLogicalOrEmpty(p string) string {
	c, err := cleanLogical(p)
	if err != nil {
		return "\x00invalid"
	}
	return c
}

func joinLogical(dir, name string) string {
	if dir == "" {
		return name
	}
	return dir + "/" + name
}

func (a *App) searchFiles(user *User, roles RolesStore, logical, q string) []fileEntry {
	roots := []struct{ abs, canon string }{}
	addRoot := func(abs, canon string) {
		roots = append(roots, struct {
			abs, canon string
		}{abs, canon})
	}
	if cleanLogicalOrEmpty(logical) == "" {
		for _, area := range areaNames {
			addRoot(filepath.Join(a.cfg.StorageDir, area), area)
		}
		addRoot(filepath.Join(a.cfg.StorageDir, "personal", user.Username), "personal/"+user.Username)
		if user.hasPerm(roles, "files.view_others_personal") {
			if items, err := os.ReadDir(filepath.Join(a.cfg.StorageDir, "personal")); err == nil {
				for _, it := range items {
					if it.IsDir() && it.Name() != user.Username && !strings.HasPrefix(it.Name(), "_") {
						addRoot(filepath.Join(a.cfg.StorageDir, "personal", it.Name()), "personal/"+it.Name())
					}
				}
			}
		}
	} else {
		abs, canon, err := a.resolveLogical(user, roles, logical, false)
		if err != nil {
			return []fileEntry{}
		}
		addRoot(abs, canon)
	}
	out := []fileEntry{}
	visited := 0
	for _, root := range roots {
		_ = filepath.WalkDir(root.abs, func(p string, d os.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if len(out) >= 200 || visited > 10000 {
				return filepath.SkipAll // actually stop walking (exam F-14)
			}
			visited++
			name := d.Name()
			if strings.HasPrefix(name, ".") {
				if d.IsDir() && p != root.abs {
					return filepath.SkipDir
				}
				return nil
			}
			if p == root.abs {
				return nil
			}
			if !strings.Contains(strings.ToLower(name), q) {
				return nil
			}
			info, ierr := d.Info()
			if ierr != nil {
				return nil
			}
			rel, _ := filepath.Rel(root.abs, p)
			logical := joinLogical(root.canon, filepath.ToSlash(rel))
			out = append(out, entryFor(p, logical, info))
			return nil
		})
		if len(out) >= 200 {
			break
		}
	}
	sortEntries(out)
	return out
}

/* ------------------------------------------------------------ content + thumbs */

func (a *App) handleContent(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.download") {
		return
	}
	abs, canon, err := a.resolveLogical(user, roles, r.URL.Query().Get("path"), false)
	if err != nil {
		writeErr(w, err)
		return
	}
	f, err := os.Open(abs)
	if err != nil {
		if a.serveColdHit(w, canon) {
			return
		}
		notFound(w)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		notFound(w)
		return
	}
	a.recordRecent(user.Username, canon)
	a.touchAccess(canon)
	name := info.Name()
	// Safe serving (exam F-05): only media/PDF/text inline types are served
	// inline; everything else downloads as an opaque attachment, always with
	// nosniff and (for non-inline) a sandbox CSP so uploaded HTML/SVG/JS can
	// never execute in this origin.
	ct, inline := serveContentType(name)
	w.Header().Set("Content-Type", ct)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if !inline {
		w.Header().Set("Content-Security-Policy", "sandbox")
		w.Header().Set("Content-Disposition", "attachment; filename=\""+strings.ReplaceAll(name, "\"", "")+"\"")
	}
	// ServeContent handles Range (video seek) and conditional requests.
	http.ServeContent(w, r, name, info.ModTime(), f)
}

// serveContentType returns (contentType, inlineAllowed).
func serveContentType(name string) (string, bool) {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".jpg", ".jpeg":
		return "image/jpeg", true
	case ".png":
		return "image/png", true
	case ".gif":
		return "image/gif", true
	case ".webp":
		return "image/webp", true
	case ".mp4", ".m4v":
		return "video/mp4", true
	case ".webm":
		return "video/webm", true
	case ".mov":
		return "video/quicktime", true
	case ".pdf":
		return "application/pdf", true
	case ".txt", ".md", ".log", ".csv":
		return "text/plain; charset=utf-8", true
	case ".json":
		return "application/json", true
	default:
		return "application/octet-stream", false
	}
}

func (a *App) handleThumb(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.browse") {
		return
	}
	abs, canon, err := a.resolveLogical(user, roles, r.URL.Query().Get("path"), false)
	if err != nil {
		writeErr(w, err)
		return
	}
	info, err := os.Stat(abs)
	if err != nil || info.IsDir() {
		if a.serveColdHit(w, canon) {
			return
		}
		notFound(w)
		return
	}
	a.touchAccess(canon)
	sizeClass := r.URL.Query().Get("size")
	if sizeClass != "preview" {
		sizeClass = "thumb"
	}
	ext := strings.ToLower(filepath.Ext(info.Name()))
	if ext == ".webp" {
		// stdlib has no webp decoder; the fallthrough serves the ORIGINAL,
		// so it requires download permission, not just browse (exam F-18).
		if !requirePerm(w, user, roles, "files.download") {
			return
		}
		// stdlib has no webp decoder; serve the original (browsers scale it).
		f, ferr := os.Open(abs)
		if ferr != nil {
			notFound(w)
			return
		}
		defer f.Close()
		http.ServeContent(w, r, info.Name(), info.ModTime(), f)
		return
	}
	if sizeClass == "preview" {
		a.previewDemandGen.Add(1)
	}
	cachePath, err := a.ensureThumb(abs, info, sizeClass)
	if err != nil {
		// Some camera JPEGs (e.g. MPO/multi-picture files with unstuffed
		// entropy markers) fail Go's strict decoder but decode fine in
		// browsers. Serve the original as the preview (download permission
		// required, exactly like the webp-original path above).
		if !requirePerm(w, user, roles, "files.download") {
			return
		}
		f, ferr := os.Open(abs)
		if ferr != nil {
			notFound(w)
			return
		}
		defer f.Close()
		w.Header().Set("Cache-Control", "private, max-age=3600")
		http.ServeContent(w, r, info.Name(), info.ModTime(), f)
		return
	}
	_ = canon
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	http.ServeFile(w, r, cachePath)
}

func (a *App) thumbDir() string {
	if a.cfg.StorageDir != "" {
		return filepath.Join(a.cfg.StorageDir, "thumbs")
	}
	return filepath.Join(a.cfg.DataDir, "thumbs")
}

func (a *App) legacyThumbDir() string { return filepath.Join(a.cfg.DataDir, "thumbs") }

// migrateThumbCache copies previously cached thumbs from the legacy
// <DataDir>/thumbs location into the storage-area cache so existing
// previews are not regenerated. Best-effort and idempotent.
func (a *App) migrateThumbCache() {
	dstDir := a.thumbDir()
	srcDir := a.legacyThumbDir()
	if srcDir == dstDir {
		return
	}
	items, err := os.ReadDir(srcDir)
	if err != nil {
		return
	}
	_ = os.MkdirAll(dstDir, 0o750)
	for _, it := range items {
		if it.IsDir() || !strings.HasSuffix(strings.ToLower(it.Name()), ".jpg") {
			continue
		}
		dst := filepath.Join(dstDir, it.Name())
		if _, err := os.Stat(dst); err == nil {
			continue
		}
		src, err := os.Open(filepath.Join(srcDir, it.Name()))
		if err != nil {
			continue
		}
		out, err := os.Create(dst)
		if err != nil {
			src.Close()
			continue
		}
		_, _ = io.Copy(out, src)
		src.Close()
		out.Close()
	}
}

// thumbCall is one in-flight generation; followers wait on done.
type thumbCall struct {
	done chan struct{}
}

func (a *App) maybePruneThumbCache() {
	now := time.Now().UnixNano()
	last := a.thumbLastPrune.Load()
	if now-last < int64(time.Minute) {
		return
	}
	if !a.thumbLastPrune.CompareAndSwap(last, now) {
		return
	}
	go a.pruneThumbCache()
}

func (a *App) ensureThumb(abs string, info os.FileInfo, sizeClass string) (string, error) {
	key := thumbCacheKey(abs, info, sizeClass)
	cachePath := filepath.Join(a.thumbDir(), key+".jpg")
	touchCache := func() {
		// LRU touch at most once an hour per file: a Chtimes write on every
		// hit is a needless disk write on the slow HDD for a LAN cache hit.
		if st, err := os.Stat(cachePath); err == nil && time.Since(st.ModTime()) > time.Hour {
			_ = os.Chtimes(cachePath, time.Now(), time.Now())
		}
	}
	if _, err := os.Stat(cachePath); err == nil {
		touchCache()
		return cachePath, nil
	}
	// Singleflight: concurrent requests for the same thumb share one
	// generation; distinct thumbs generate on a bounded worker pool (2)
	// instead of one global lock, so a folder of fresh thumbs fills in
	// parallel (disk IO overlaps) and prune no longer blocks serving.
	for {
		a.thumbMu.Lock()
		if c, ok := a.thumbInflight[cachePath]; ok {
			a.thumbMu.Unlock()
			<-c.done
			if _, err := os.Stat(cachePath); err == nil {
				touchCache()
				return cachePath, nil
			}
			continue // leader failed; try to become the leader
		}
		c := &thumbCall{done: make(chan struct{})}
		a.thumbInflight[cachePath] = c
		a.thumbMu.Unlock()

		a.thumbSem <- struct{}{}
		genErr := a.generateThumb(abs, cachePath, sizeClass)
		<-a.thumbSem

		a.thumbMu.Lock()
		delete(a.thumbInflight, cachePath)
		close(c.done)
		a.thumbMu.Unlock()

		if genErr != nil {
			return "", genErr
		}
		a.maybePruneThumbCache()
		return cachePath, nil
	}
}

// queuePrewarm generates 320px thumbs in the background for the page just
// listed (plus the next page), so paging through older files does not wait on
// cold generation. Best-effort, capped, and serialized through the same
// thumbMu/thumbSem as on-demand generation; it yields as soon as the user
// starts opening previews.
func (a *App) queuePrewarm(absPaths []string) {
	if len(absPaths) == 0 {
		return
	}
	paths := append([]string(nil), absPaths...)
	startDemand := a.previewDemandGen.Load()
	go func() {
		for _, abs := range paths {
			if a.previewDemandGen.Load() != startDemand {
				return // user is opening previews; stop prewarming so they jump the queue
			}
			info, err := os.Stat(abs)
			if err != nil || info.IsDir() {
				continue
			}
			_, _ = a.ensureThumb(abs, info, "thumb")
			time.Sleep(50 * time.Millisecond) // let on-demand requests grab the workers between items
		}
	}()
}

// prewarmPreview best-effort generates the 1280px preview for a newly
// uploaded image in the background, so opening it later is instant.
func (a *App) prewarmPreview(abs string) {
	if !wantThumb(abs) {
		return
	}
	if strings.EqualFold(filepath.Ext(abs), ".webp") {
		return
	}
	go func() {
		info, err := os.Stat(abs)
		if err != nil || info.IsDir() {
			return
		}
		_, _ = a.ensureThumb(abs, info, "thumb")
		_, _ = a.ensureThumb(abs, info, "preview")
	}()
}

func thumbCacheKey(abs string, info os.FileInfo, sizeClass string) string {
	// "|q2": preview JPEG quality raised 78 -> 88; bump suffix to invalidate stale cache.
	h := sha256.Sum256([]byte(fmt.Sprintf("%s|%d|%d|%s|q2", abs, info.ModTime().UnixNano(), info.Size(), sizeClass)))
	return hex.EncodeToString(h[:])
}

const maxThumbPixels = 40_000_000

// jpegFirstImage returns data truncated just after the first JPEG image's
// EOI marker, walking segments properly (EXIF APP1 thumbnails skipped by
// segment length, entropy data scanned with FF00/restart handling). Returns
// nil when no complete first image is found.
func jpegFirstImage(data []byte) []byte {
	n := len(data)
	if n < 4 || data[0] != 0xFF || data[1] != 0xD8 {
		return nil
	}
	i := 2
	for i+1 < n {
		if data[i] != 0xFF {
			i++
			continue
		}
		m := data[i+1]
		if m == 0xFF {
			i++
			continue
		}
		if m == 0xD9 {
			return data[:i+2]
		}
		if m == 0xDA { // SOS: skip header, then scan entropy-coded data
			if i+4 > n {
				return nil
			}
			segLen := int(data[i+2])<<8 | int(data[i+3])
			j := i + 2 + segLen
			for j+1 < n {
				if data[j] != 0xFF {
					j++
					continue
				}
				nxt := data[j+1]
				if nxt == 0x00 || (nxt >= 0xD0 && nxt <= 0xD7) {
					j += 2
					continue
				}
				if nxt == 0xD9 {
					return data[:j+2]
				}
				j += 2
			}
			return nil
		}
		if m == 0x01 || (m >= 0xD0 && m <= 0xD9) {
			i += 2
			continue
		}
		if i+4 > n {
			return nil
		}
		segLen := int(data[i+2])<<8 | int(data[i+3])
		if segLen < 2 {
			return nil
		}
		i += 2 + segLen
	}
	return nil
}

func (a *App) generateThumb(srcAbs, cachePath, sizeClass string) error {
	f, err := os.Open(srcAbs)
	if err != nil {
		return err
	}
	defer f.Close()
	cfg, format, err := image.DecodeConfig(f)
	if err != nil {
		return err
	}
	_ = format
	if int64(cfg.Width)*int64(cfg.Height) > int64(maxThumbPixels) { // int64: 32-bit int overflows on linux/386 (exam F-08)
		return fmt.Errorf("image too large for thumbnailing")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	img, _, err := image.Decode(f)
	if err != nil {
		// Some cameras write MPO (multi-picture) JPEGs: Go's decoder fails
		// mid-stream on the second image ("missing 0xff00 sequence").
		// Retry with only the first image (truncate at its EOI marker).
		if _, serr := f.Seek(0, io.SeekStart); serr == nil {
			if data, rerr := io.ReadAll(io.LimitReader(f, 64<<20)); rerr == nil {
				if trunc := jpegFirstImage(data); trunc != nil {
					if img2, derr := jpeg.Decode(bytes.NewReader(trunc)); derr == nil {
						img = img2
						err = nil
					}
				}
			}
		}
		if err != nil {
			return err
		}
	}
	width := 320
	if sizeClass == "preview" {
		width = 1280
	}
	resized := resizeToWidth(img, width)
	if err := os.MkdirAll(filepath.Dir(cachePath), 0o750); err != nil {
		return err
	}
	tmp := cachePath + ".tmp"
	out, err := os.Create(tmp)
	if err != nil {
		return err
	}
	quality := 78 // 320px thumbs stay light; 1280px previews get a bit more fidelity
	if sizeClass == "preview" {
		quality = 88
	}
	encErr := jpeg.Encode(out, resized, &jpeg.Options{Quality: quality})
	closeErr := out.Close()
	if encErr != nil {
		os.Remove(tmp)
		return encErr
	}
	if closeErr != nil {
		os.Remove(tmp)
		return closeErr
	}
	return os.Rename(tmp, cachePath)
}

func (a *App) pruneThumbCache() {
	dir := a.thumbDir()
	items, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	type hf struct {
		path string
		size int64
		mod  time.Time
	}
	files := []hf{}
	var total int64
	for _, it := range items {
		if it.IsDir() || !strings.HasSuffix(it.Name(), ".jpg") {
			continue
		}
		info, err := it.Info()
		if err != nil {
			continue
		}
		files = append(files, hf{filepath.Join(dir, it.Name()), info.Size(), info.ModTime()})
		total += info.Size()
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mod.Before(files[j].mod) })
	for _, f := range files {
		if total <= a.cfg.ThumbCacheBytes {
			break
		}
		if os.Remove(f.path) == nil {
			total -= f.size
		}
	}
}

// resizeToWidth: simple bilinear resample, never upscales. Column/row
// sample positions and weights are precomputed once (the old version did
// float64 divisions per pixel); inner loop is float32 on the Pix slice.
func resizeToWidth(src image.Image, targetW int) image.Image {
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	if sw <= targetW || sw == 0 {
		return src
	}
	dw := targetW
	dh := int(float64(sh) * float64(targetW) / float64(sw))
	if dh < 1 {
		dh = 1
	}
	// Fast path for the common decoded types (YCbCr JPEGs): sample via
	// fastColorAt into row buffers; generic images use the same sampler.
	type colSamp struct {
		x0, x1 int
		fx     float32
	}
	cols := make([]colSamp, dw)
	xStep := float64(sw) / float64(dw)
	for x := 0; x < dw; x++ {
		sx := float64(x) * xStep
		x0 := int(sx)
		x1 := x0 + 1
		if x1 >= sw {
			x1 = sw - 1
		}
		cols[x] = colSamp{x0, x1, float32(sx - float64(x0))}
	}
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	yStep := float64(sh) / float64(dh)
	for y := 0; y < dh; y++ {
		sy := float64(y) * yStep
		y0 := int(sy)
		y1 := y0 + 1
		if y1 >= sh {
			y1 = sh - 1
		}
		fy := float32(sy - float64(y0))
		wfyt := 1 - fy
		iy0, iy1 := b.Min.Y+y0, b.Min.Y+y1
		off := y * dst.Stride
		for x := 0; x < dw; x++ {
			cs := cols[x]
			fx := cs.fx
			wfxt := 1 - fx
			c00 := fastColorAt(src, b.Min.X+cs.x0, iy0)
			c10 := fastColorAt(src, b.Min.X+cs.x1, iy0)
			c01 := fastColorAt(src, b.Min.X+cs.x0, iy1)
			c11 := fastColorAt(src, b.Min.X+cs.x1, iy1)
			lerp := func(aa, bb, cc, dd uint32) uint8 {
				t := float32(aa)*wfxt + float32(bb)*fx
				bo := float32(cc)*wfxt + float32(dd)*fx
				iv := uint32(t*wfyt + bo*fy + 0.5)
				if iv > 65535 {
					iv = 65535
				}
				return uint8(iv >> 8)
			}
			dst.Pix[off+x*4+0] = lerp(c00[0], c10[0], c01[0], c11[0])
			dst.Pix[off+x*4+1] = lerp(c00[1], c10[1], c01[1], c11[1])
			dst.Pix[off+x*4+2] = lerp(c00[2], c10[2], c01[2], c11[2])
			dst.Pix[off+x*4+3] = 255
		}
	}
	return dst
}

func colorAt(img image.Image, x, y int) [3]uint32 {
	r, g, b, _ := img.At(x, y).RGBA()
	return [3]uint32{r, g, b}
}

// fastColorAt samples pixels without interface At() conversions for the
// common decoded types (JPEG -> YCbCr, PNG -> RGBA/NRGBA). Falls back to At.
func fastColorAt(img image.Image, x, y int) [3]uint32 {
	switch im := img.(type) {
	case *image.YCbCr:
		yy := im.YOffset(x, y)
		cc := im.COffset(x, y)
		r, g, b := color.YCbCrToRGB(im.Y[yy], im.Cb[cc], im.Cr[cc])
		return [3]uint32{uint32(r) << 8, uint32(g) << 8, uint32(b) << 8}
	case *image.RGBA:
		c := im.RGBAAt(x, y)
		return [3]uint32{uint32(c.R) << 8, uint32(c.G) << 8, uint32(c.B) << 8}
	case *image.NRGBA:
		c := im.NRGBAAt(x, y)
		return [3]uint32{uint32(c.R) << 8, uint32(c.G) << 8, uint32(c.B) << 8}
	default:
		return colorAt(img, x, y)
	}
}

var _ = gif.Decode
var _ = png.Decode

/* ------------------------------------------------------------ mutations */

func (a *App) handleCreateFolder(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.create_folder") {
		return
	}
	var body struct {
		Path string `json:"path"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	abs, canon, err := a.resolveLogical(user, roles, body.Path, true)
	if err != nil {
		writeErr(w, err)
		return
	}
	if canon == "" || isArea(canon) || canon == "personal" {
		writeJSON(w, 400, map[string]any{"error": "Choose a folder inside an area.", "code": "BAD_REQUEST"})
		return
	}
	parent := filepath.Dir(abs)
	if info, err := os.Stat(parent); err != nil || !info.IsDir() {
		writeJSON(w, 404, map[string]any{"error": "Parent folder not found.", "code": "NOT_FOUND"})
		return
	}
	if err := os.Mkdir(abs, 0o750); err != nil {
		if os.IsExist(err) {
			writeJSON(w, 409, map[string]any{"error": "That folder already exists.", "code": "EXISTS"})
			return
		}
		writeErr(w, err)
		return
	}
	a.audit(user.Username, "FOLDER_CREATED", canon, "")
	writeJSON(w, 201, map[string]any{"ok": true, "path": canon})
}

func (a *App) handleUpload(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.upload") {
		return
	}
	// Stream parts; never buffer the file in RAM (2 GB machine).
	mr, err := r.MultipartReader()
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": "Expected multipart upload.", "code": "BAD_REQUEST"})
		return
	}
	destDirLogical := ""
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			writeJSON(w, 400, map[string]any{"error": "Bad upload stream.", "code": "BAD_REQUEST"})
			return
		}
		if part.FormName() == "path" {
			b, _ := io.ReadAll(io.LimitReader(part, 4096))
			destDirLogical = string(b)
			part.Close()
			continue
		}
		if part.FormName() != "file" || part.FileName() == "" {
			part.Close()
			continue
		}
		a.streamUploadTo(w, r, user, roles, part, destDirLogical)
		part.Close()
		return
	}
	writeJSON(w, 400, map[string]any{"error": "No file received.", "code": "BAD_REQUEST"})
}

var errUploadTooLarge = fmt.Errorf("upload exceeds quota")
var errUploadDiskFull = fmt.Errorf("disk is full")

// uploadGuardWriter enforces the personal quota DURING the stream and
// re-checks free disk space every 64MiB (exam F-11) — pre-checks alone were
// bypassed by a single large upload.
type uploadGuardWriter struct {
	app       *App
	w         io.Writer
	limit     int64 // max bytes this upload may write; -1 = unlimited
	written   int64
	nextCheck int64
}

func (g *uploadGuardWriter) Write(p []byte) (int, error) {
	if g.limit >= 0 && g.written+int64(len(p)) > g.limit {
		return 0, errUploadTooLarge
	}
	n, err := g.w.Write(p)
	g.written += int64(n)
	if err == nil && g.written >= g.nextCheck {
		g.nextCheck += 64 << 20
		if st := g.app.diskStatus(); st.Known && st.FreeBytes < (256<<20) {
			return n, errUploadDiskFull
		}
	}
	return n, err
}

func (a *App) streamUploadTo(w http.ResponseWriter, r *http.Request, user *User, roles RolesStore, part *multipart.Part, destDirLogical string) {
	dirAbs, dirCanon, err := a.resolveLogical(user, roles, destDirLogical, true)
	if err != nil {
		writeErr(w, err)
		return
	}
	// Destination must be an area or a personal/<user> folder — never the
	// storage root or the personal/ root (exam F-17: stranded files).
	if dirCanon == "" || dirCanon == "personal" {
		writeJSON(w, 400, map[string]any{"error": "Choose a destination folder inside an area.", "code": "BAD_REQUEST"})
		return
	}
	info, err := os.Stat(dirAbs)
	if err != nil || !info.IsDir() {
		writeJSON(w, 404, map[string]any{"error": "Destination folder not found.", "code": "NOT_FOUND"})
		return
	}
	if st := a.diskStatus(); st.Known && (st.FreeBytes < (1<<30) || (st.TotalBytes > 0 && st.FreeBytes*100/st.TotalBytes < 5)) {
		writeJSON(w, 507, map[string]any{"error": "Not enough free disk space to upload.", "code": "DISK_FULL"})
		return
	}
	name := path.Base(strings.ReplaceAll(part.FileName(), "\\", "/"))
	if name == "." || name == "/" || strings.HasPrefix(name, ".") || strings.Contains(name, "/") {
		writeJSON(w, 400, map[string]any{"error": "Invalid file name.", "code": "BAD_REQUEST"})
		return
	}
	// Personal quota (own folder only), enforced during the stream.
	var limit int64 = -1
	if user.QuotaMB > 0 && strings.HasPrefix(dirCanon, "personal/"+user.Username) {
		used := dirSize(filepath.Join(a.cfg.StorageDir, "personal", user.Username))
		remaining := int64(user.QuotaMB)*1024*1024 - used
		if remaining <= 0 {
			writeJSON(w, 507, map[string]any{"error": "Your personal folder quota is full.", "code": "QUOTA_EXCEEDED"})
			return
		}
		limit = remaining
	}
	tmpName := fmt.Sprintf(".upload-%s.part", newID())
	tmpAbs := filepath.Join(dirAbs, tmpName)
	out, err := os.Create(tmpAbs)
	if err != nil {
		writeErr(w, err)
		return
	}
	h := sha256.New()
	guard := &uploadGuardWriter{app: a, w: io.MultiWriter(out, h), limit: limit, nextCheck: 64 << 20}
	written, copyErr := io.Copy(guard, part)
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil {
		os.Remove(tmpAbs)
		if copyErr == errUploadTooLarge {
			writeJSON(w, 507, map[string]any{"error": "Upload exceeds your remaining personal quota.", "code": "QUOTA_EXCEEDED"})
			return
		}
		if copyErr == errUploadDiskFull {
			writeJSON(w, 507, map[string]any{"error": "Disk filled up during upload.", "code": "DISK_FULL"})
			return
		}
		writeJSON(w, 500, map[string]any{"error": "Upload failed while writing to disk.", "code": "IO_ERROR"})
		return
	}
	// Atomic no-overwrite finalise: hard-link the temp to a free final name
	// (fails if the name exists), falling back to a locked rename.
	var finalAbs string
	for i := 0; i < 1000; i++ {
		cand := filepath.Join(dirAbs, name)
		if i > 0 {
			ext := filepath.Ext(name)
			cand = filepath.Join(dirAbs, fmt.Sprintf("%s (%d)%s", strings.TrimSuffix(name, ext), i, ext))
		}
		if err := os.Link(tmpAbs, cand); err == nil {
			finalAbs = cand
			break
		}
	}
	if finalAbs == "" {
		os.Remove(tmpAbs)
		writeJSON(w, 500, map[string]any{"error": "Upload failed while finalising the file.", "code": "IO_ERROR"})
		return
	}
	os.Remove(tmpAbs)
	finalName := filepath.Base(finalAbs)
	canon := joinLogical(dirCanon, finalName)
	sum := hex.EncodeToString(h.Sum(nil))
	a.audit(user.Username, "FILE_UPLOADED", canon, fmt.Sprintf("size=%d sha256=%s", written, sum[:16]))
	a.prewarmPreview(finalAbs)
	st, _ := os.Stat(finalAbs)
	var entry fileEntry
	if st != nil {
		entry = entryFor(finalAbs, canon, st)
	}
	writeJSON(w, 201, map[string]any{"ok": true, "path": canon, "entry": entry})
}

func uniqueAbsPath(abs string) string {
	if _, err := os.Stat(abs); os.IsNotExist(err) {
		return abs
	}
	dir, base := filepath.Dir(abs), filepath.Base(abs)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for i := 1; ; i++ {
		cand := filepath.Join(dir, fmt.Sprintf("%s (%d)%s", stem, i, ext))
		if _, err := os.Stat(cand); os.IsNotExist(err) {
			return cand
		}
	}
}

func dirSize(root string) int64 {
	var total int64
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if info, ierr := d.Info(); ierr == nil {
				total += info.Size()
			}
		}
		return nil
	})
	return total
}

func (a *App) handleRename(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.rename") {
		return
	}
	var body struct {
		Path    string `json:"path"`
		NewName string `json:"newName"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	newName := strings.TrimSpace(strings.ReplaceAll(body.NewName, "\\", "/"))
	if newName == "" || strings.Contains(newName, "/") || strings.HasPrefix(newName, ".") || newName == "." || newName == ".." {
		writeJSON(w, 400, map[string]any{"error": "Invalid name.", "code": "BAD_REQUEST"})
		return
	}
	abs, canon, err := a.resolveLogical(user, roles, body.Path, true)
	if err != nil {
		writeErr(w, err)
		return
	}
	if canon == "" || isArea(canon) || canon == "personal" || strings.Count(canon, "/") == 1 && strings.HasPrefix(canon, "personal/") {
		writeJSON(w, 400, map[string]any{"error": "Top-level folders cannot be renamed.", "code": "BAD_REQUEST"})
		return
	}
	dest := filepath.Join(filepath.Dir(abs), newName)
	a.fsMu.Lock()
	if _, err := os.Stat(dest); err == nil {
		a.fsMu.Unlock()
		writeJSON(w, 409, map[string]any{"error": "A file or folder with that name already exists here.", "code": "EXISTS"})
		return
	}
	renameErr := os.Rename(abs, dest)
	a.fsMu.Unlock()
	if renameErr != nil {
		writeErr(w, renameErr)
		return
	}
	newCanon := joinLogical(logicalParent(canon), newName)
	a.audit(user.Username, "FILE_RENAMED", newCanon, "from="+canon)
	writeJSON(w, 200, map[string]any{"ok": true, "path": newCanon})
}

func (a *App) handleMove(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.move") {
		return
	}
	var body struct {
		From  string `json:"from"`
		ToDir string `json:"toDir"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	srcAbs, srcCanon, err := a.resolveLogical(user, roles, body.From, true)
	if err != nil {
		writeErr(w, err)
		return
	}
	dstAbs, dstCanon, err := a.resolveLogical(user, roles, body.ToDir, true)
	if err != nil {
		writeErr(w, err)
		return
	}
	// Top-level shape guards (exam F-03): never move the storage root, a
	// whole area, or the personal tree/<user> roots; never move INTO the
	// root or personal/ root.
	srcParts := strings.Split(srcCanon, "/")
	if srcCanon == "" || isArea(srcCanon) || srcCanon == "personal" ||
		(len(srcParts) == 2 && srcParts[0] == "personal") {
		writeJSON(w, 400, map[string]any{"error": "Top-level folders cannot be moved.", "code": "BAD_REQUEST"})
		return
	}
	if dstCanon == "" || dstCanon == "personal" {
		writeJSON(w, 400, map[string]any{"error": "Choose a destination folder inside an area.", "code": "BAD_REQUEST"})
		return
	}
	if info, err := os.Stat(dstAbs); err != nil || !info.IsDir() {
		writeJSON(w, 404, map[string]any{"error": "Destination folder not found.", "code": "NOT_FOUND"})
		return
	}
	if strings.HasPrefix(dstCanon+"/", srcCanon+"/") || dstCanon == srcCanon {
		writeJSON(w, 400, map[string]any{"error": "Cannot move a folder into itself.", "code": "BAD_REQUEST"})
		return
	}
	a.fsMu.Lock()
	dest := uniqueAbsPath(filepath.Join(dstAbs, filepath.Base(srcAbs)))
	moveErr := os.Rename(srcAbs, dest)
	a.fsMu.Unlock()
	if moveErr != nil {
		writeErr(w, moveErr)
		return
	}
	newCanon := joinLogical(dstCanon, filepath.Base(dest))
	a.audit(user.Username, "FILE_MOVED", newCanon, "from="+srcCanon)
	writeJSON(w, 200, map[string]any{"ok": true, "path": newCanon})
}

/* ------------------------------------------------------------ trash */

type trashItem struct {
	ID           string `json:"id"`
	Owner        string `json:"owner"`
	OriginalPath string `json:"originalPath"`
	Name         string `json:"name"`
	StoredPath   string `json:"storedPath"` // absolute, internal only
	TrashedAt    string `json:"trashedAt"`
	Size         int64  `json:"size"`
	IsDir        bool   `json:"isDir"`
}

func (a *App) trashPath() string { return filepath.Join(a.cfg.DataDir, "trash.json") }

func (a *App) loadTrash() ([]trashItem, error) {
	var items []trashItem
	if err := readJSON(a.trashPath(), &items); err != nil {
		if os.IsNotExist(err) {
			return []trashItem{}, nil
		}
		return nil, err
	}
	if items == nil {
		items = []trashItem{}
	}
	return items, nil
}

func (a *App) saveTrash(items []trashItem) error { return writeJSONAtomic(a.trashPath(), items) }

// trashDir is on the STORAGE filesystem on purpose (exam F-02): data and
// storage may be different mounts, and os.Rename cannot cross devices.
func (a *App) trashDir() string { return filepath.Join(a.cfg.StorageDir, ".trash") }

// movePath renames, falling back to copy+delete across devices.
func movePath(src, dst string) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		data, rerr := os.ReadFile(src)
		if rerr != nil {
			return rerr
		}
		if werr := os.WriteFile(dst, data, info.Mode().Perm()); werr != nil {
			return werr
		}
		return os.Remove(src)
	}
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, rerr := filepath.Rel(src, p)
		if rerr != nil {
			return rerr
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o750)
		}
		fi, ierr := d.Info()
		if ierr != nil {
			return ierr
		}
		data, rerr := os.ReadFile(p)
		if rerr != nil {
			return rerr
		}
		return os.WriteFile(target, data, fi.Mode().Perm())
	})
}

// migrateLegacyTrash moves pre-fix trash payloads (under DataDir/trash) onto
// the storage filesystem and drops entries whose payload is gone (exam
// F-02/F-26 startup reconciliation). Runs once at startup.
func (a *App) migrateLegacyTrash() {
	items, err := a.loadTrash()
	if err != nil || len(items) == 0 {
		return
	}
	changed := false
	kept := []trashItem{}
	for _, it := range items {
		stored := it.StoredPath
		legacyPrefix := filepath.Join(a.cfg.DataDir, "trash") + string(filepath.Separator)
		if strings.HasPrefix(stored, legacyPrefix) {
			newStored := filepath.Join(a.trashDir(), it.ID, it.Name)
			if err := os.MkdirAll(filepath.Dir(newStored), 0o750); err == nil {
				if merr := movePath(stored, newStored); merr == nil {
					it.StoredPath = newStored
					stored = newStored
					changed = true
				} else {
					logf("trash migration failed for %s: %v", it.ID, merr)
				}
			}
		}
		if _, serr := os.Stat(stored); serr != nil {
			logf("dropping dangling trash entry %s (payload missing: %s)", it.ID, it.OriginalPath)
			changed = true
			continue
		}
		kept = append(kept, it)
	}
	if changed {
		if err := a.saveTrash(kept); err != nil {
			logf("trash migration save failed: %v", err)
		}
	}
}

func (a *App) handleTrashCreate(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.delete") {
		return
	}
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := decodeJSONBody(r, &body, 64<<10); err != nil {
		badJSON(w, err)
		return
	}
	if len(body.Paths) == 0 {
		writeJSON(w, 400, map[string]any{"error": "No paths given.", "code": "BAD_REQUEST"})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	items, err := a.loadTrash()
	if err != nil {
		writeErr(w, err)
		return
	}
	// Pass 1: validate everything first — no silent skips (exam F-02).
	type prepared struct {
		abs, canon string
		info       os.FileInfo
	}
	var ready []prepared
	for _, p := range body.Paths {
		abs, canon, err := a.resolveLogical(user, roles, p, true)
		if err != nil {
			writeErr(w, err)
			return
		}
		parts := strings.Split(canon, "/")
		if canon == "" || isArea(canon) || canon == "personal" || (len(parts) == 2 && parts[0] == "personal") {
			writeJSON(w, 400, map[string]any{"error": "Top-level folders cannot be deleted.", "code": "BAD_REQUEST"})
			return
		}
		info, err := os.Stat(abs)
		if err != nil {
			writeJSON(w, 404, map[string]any{"error": "Not found: " + canon, "code": "NOT_FOUND"})
			return
		}
		ready = append(ready, prepared{abs, canon, info})
	}
	// Pass 2: move onto the STORAGE filesystem (.trash), same device.
	for _, it := range ready {
		id := newID()
		var size int64
		if it.info.IsDir() {
			size = dirSize(it.abs)
		} else {
			size = it.info.Size()
		}
		storedDir := filepath.Join(a.trashDir(), id)
		if err := os.MkdirAll(storedDir, 0o750); err != nil {
			_ = a.saveTrash(items)
			writeErr(w, err)
			return
		}
		stored := filepath.Join(storedDir, it.info.Name())
		if err := movePath(it.abs, stored); err != nil {
			_ = a.saveTrash(items)
			writeErr(w, err)
			return
		}
		items = append(items, trashItem{
			ID: id, Owner: user.Username, OriginalPath: it.canon, Name: it.info.Name(),
			StoredPath: stored, TrashedAt: nowStr(), Size: size, IsDir: it.info.IsDir(),
		})
		a.appendAudit(user.Username, "FILE_TRASHED", it.canon, fmt.Sprintf("size=%d", size))
	}
	if err := a.saveTrash(items); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (a *App) handleTrashList(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !user.hasPerm(roles, "files.delete") && !user.hasPerm(roles, "files.restore") && !user.hasPerm(roles, "files.permanent_delete") {
		writeJSON(w, 403, map[string]any{"error": "Forbidden.", "code": "FORBIDDEN"})
		return
	}
	items, err := a.loadTrash()
	if err != nil {
		writeErr(w, err)
		return
	}
	seesAll := user.hasPerm(roles, "files.permanent_delete")
	// DTO without StoredPath: absolute server paths must not leak (exam F-19).
	type trashPublic struct {
		ID           string `json:"id"`
		Owner        string `json:"owner"`
		OriginalPath string `json:"originalPath"`
		Name         string `json:"name"`
		TrashedAt    string `json:"trashedAt"`
		Size         int64  `json:"size"`
		IsDir        bool   `json:"isDir"`
	}
	out := []trashPublic{}
	for _, it := range items {
		if seesAll || it.Owner == user.Username {
			out = append(out, trashPublic{it.ID, it.Owner, it.OriginalPath, it.Name, it.TrashedAt, it.Size, it.IsDir})
		}
	}
	// newest first
	sort.Slice(out, func(i, j int) bool { return out[i].TrashedAt > out[j].TrashedAt })
	writeJSON(w, 200, map[string]any{"items": out})
}

func (a *App) findTrash(w http.ResponseWriter, r *http.Request, user *User, roles RolesStore, id string) (*trashItem, []trashItem, bool) {
	items, err := a.loadTrash()
	if err != nil {
		writeErr(w, err)
		return nil, nil, false
	}
	for i := range items {
		if items[i].ID == id {
			it := &items[i]
			if it.Owner != user.Username && !user.hasPerm(roles, "files.permanent_delete") {
				writeJSON(w, 403, map[string]any{"error": "Forbidden.", "code": "FORBIDDEN"})
				return nil, nil, false
			}
			return it, items, true
		}
	}
	writeJSON(w, 404, map[string]any{"error": "Trash item not found.", "code": "NOT_FOUND"})
	return nil, nil, false
}

func (a *App) handleTrashRestore(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.restore") {
		return
	}
	var body struct {
		ID string `json:"id"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	it, items, ok := a.findTrash(w, r, user, roles, body.ID)
	if !ok {
		return
	}
	destAbs, _, err := a.resolveLogical(user, roles, it.OriginalPath, true)
	if err != nil {
		writeErr(w, err)
		return
	}
	_ = os.MkdirAll(filepath.Dir(destAbs), 0o750)
	a.fsMu.Lock()
	destAbs = uniqueAbsPath(destAbs)
	restoreErr := movePath(it.StoredPath, destAbs)
	a.fsMu.Unlock()
	if restoreErr != nil {
		writeErr(w, restoreErr)
		return
	}
	rest := []trashItem{}
	for _, x := range items {
		if x.ID != it.ID {
			rest = append(rest, x)
		}
	}
	if err := a.saveTrash(rest); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(user.Username, "FILE_RESTORED", it.OriginalPath, "")
	writeJSON(w, 200, map[string]any{"ok": true, "path": it.OriginalPath})
}

func (a *App) handleTrashPurge(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.permanent_delete") {
		return
	}
	id := r.PathValue("id")
	a.mu.Lock()
	defer a.mu.Unlock()
	it, items, ok := a.findTrash(w, r, user, roles, id)
	if !ok {
		return
	}
	_ = os.RemoveAll(it.StoredPath)
	_ = os.RemoveAll(filepath.Dir(it.StoredPath))
	rest := []trashItem{}
	for _, x := range items {
		if x.ID != it.ID {
			rest = append(rest, x)
		}
	}
	if err := a.saveTrash(rest); err != nil {
		writeErr(w, err)
		return
	}
	a.appendAudit(user.Username, "FILE_PURGED", it.OriginalPath, fmt.Sprintf("size=%d", it.Size))
	writeJSON(w, 200, map[string]any{"ok": true})
}

/* ------------------------------------------------------------ favorites + recent */

type userMeta struct {
	Favorites map[string][]string `json:"favorites"`
	Recent    map[string][]string `json:"recent"`
}

func (a *App) metaPath() string { return filepath.Join(a.cfg.DataDir, "meta.json") }

func cloneMeta(m userMeta) userMeta {
	out := userMeta{Favorites: map[string][]string{}, Recent: map[string][]string{}}
	for k, v := range m.Favorites {
		out.Favorites[k] = append([]string{}, v...)
	}
	for k, v := range m.Recent {
		out.Recent[k] = append([]string{}, v...)
	}
	return out
}

func (a *App) loadMeta() (userMeta, error) {
	path := a.metaPath()
	stamp := stampOf(path)
	a.cacheMu.RLock()
	if a.metaSnap != nil && a.metaSnapStamp == stamp && stamp.exists {
		snap := cloneMeta(*a.metaSnap)
		a.cacheMu.RUnlock()
		return snap, nil
	}
	a.cacheMu.RUnlock()
	var m userMeta
	if err := readJSON(path, &m); err != nil {
		if os.IsNotExist(err) {
			empty := userMeta{Favorites: map[string][]string{}, Recent: map[string][]string{}}
			a.cacheMu.Lock()
			snap := cloneMeta(empty)
			a.metaSnap = &snap
			a.metaSnapStamp = stamp
			a.cacheMu.Unlock()
			return empty, nil
		}
		return m, err
	}
	if m.Favorites == nil {
		m.Favorites = map[string][]string{}
	}
	if m.Recent == nil {
		m.Recent = map[string][]string{}
	}
	a.cacheMu.Lock()
	snap := cloneMeta(m)
	a.metaSnap = &snap
	a.metaSnapStamp = stamp
	a.cacheMu.Unlock()
	return m, nil
}

func (a *App) saveMeta(m userMeta) error {
	path := a.metaPath()
	if err := writeJSONAtomic(path, m); err != nil {
		return err
	}
	a.cacheMu.Lock()
	snap := cloneMeta(m)
	a.metaSnap = &snap
	a.metaSnapStamp = stampOf(path)
	a.cacheMu.Unlock()
	return nil
}

func (a *App) recordRecent(username, logical string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	m, err := a.loadMeta()
	if err != nil {
		return
	}
	list := m.Recent[username]
	if len(list) > 0 && list[0] == logical {
		return
	}
	next := []string{logical}
	for _, p := range list {
		if p != logical {
			next = append(next, p)
		}
	}
	if len(next) > 20 {
		next = next[:20]
	}
	m.Recent[username] = next
	_ = a.saveMeta(m)
}

// handleDownloadZip streams selected files/folders as a ZIP archive.
// Used by the Files bulk "Download" button. Dotfiles are skipped; unreadable
// or cold-tier entries are skipped and counted in the audit detail.

/* ------------------------------------------------------------ upload sessions
   Resumable folder-upload sessions: the client registers the full file list
   up front; each successful file upload is marked done here. A refresh (or a
   closed tab) never loses progress — on return the client fetches the
   session and re-uploads only the missing files. Session state is just
   bookkeeping (the files themselves are validated by the upload endpoint);
   sessions are owner-only and cleaned up on completion/discard. */

type uploadSessionFile struct {
	Rel  string `json:"rel"`
	Size int64  `json:"size"`
	Done bool   `json:"done"`
}

type uploadSession struct {
	ID         string                        `json:"id"`
	Owner      string                        `json:"owner"`
	Dest       string                        `json:"dest"`
	CreatedAt  string                        `json:"createdAt"`
	Files      map[string]*uploadSessionFile `json:"files"`
	Summary    string                        `json:"summary,omitempty"`
	TotalBytes int64                         `json:"totalBytes,omitempty"`
}

func (a *App) uploadSessionPath(id string) string {
	return filepath.Join(a.cfg.DataDir, "upload-sessions", id+".json")
}

func (a *App) loadUploadSession(id string) *uploadSession {
	if id == "" || strings.ContainsAny(id, "/\\") {
		return nil
	}
	var sess uploadSession
	if err := readJSON(a.uploadSessionPath(id), &sess); err != nil {
		return nil
	}
	return &sess
}

func (a *App) saveUploadSession(sess *uploadSession) error {
	return writeJSONAtomic(a.uploadSessionPath(sess.ID), sess)
}

// handleListUploadSessions lists the caller's own upload sessions with
// progress - the durable "what is missing" log for interrupted uploads.
func (a *App) handleListUploadSessions(w http.ResponseWriter, r *http.Request) {
	user := mustUser(r)
	items, err := os.ReadDir(filepath.Join(a.cfg.DataDir, "upload-sessions"))
	out := []map[string]any{}
	if err == nil {
		for _, it := range items {
			if it.IsDir() || !strings.HasSuffix(it.Name(), ".json") {
				continue
			}
			sess := a.loadUploadSession(strings.TrimSuffix(it.Name(), ".json"))
			if sess == nil || sess.Owner != user.Username {
				continue
			}
			done := 0
			missing := []string{}
			for rel, f := range sess.Files {
				if f.Done {
					done++
				} else {
					missing = append(missing, rel)
				}
			}
			sort.Strings(missing)
			out = append(out, map[string]any{"id": sess.ID, "dest": sess.Dest, "createdAt": sess.CreatedAt, "summary": sess.Summary, "totalBytes": sess.TotalBytes, "done": done, "total": len(sess.Files), "missing": missing})
		}
	}
	writeJSON(w, 200, map[string]any{"ok": true, "sessions": out})
}

func (a *App) handleCreateUploadSession(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.upload") {
		return
	}
	var body struct {
		Dest    string `json:"dest"`
		Summary string `json:"summary"`
		Items   []struct {
			Rel  string `json:"rel"`
			Size int64  `json:"size"`
		} `json:"items"`
	}
	if err := decodeJSONBody(r, &body, 1<<20); err != nil {
		badJSON(w, err)
		return
	}
	if _, _, err := a.resolveLogical(user, roles, body.Dest, true); err != nil {
		writeErr(w, err)
		return
	}
	if len(body.Items) == 0 {
		writeJSON(w, 400, map[string]any{"error": "No files in this upload session.", "code": "BAD_REQUEST"})
		return
	}
	summary := body.Summary
	if len(summary) > 500 {
		summary = summary[:500]
	}
	sess := &uploadSession{ID: newID(), Owner: user.Username, Dest: body.Dest, CreatedAt: nowStr(), Summary: summary, Files: map[string]*uploadSessionFile{}}
	for _, it := range body.Items {
		rel := strings.TrimPrefix(strings.ReplaceAll(it.Rel, "\\", "/"), "/")
		if rel == "" || rel == "." {
			continue
		}
		sess.Files[rel] = &uploadSessionFile{Rel: rel, Size: it.Size}
		sess.TotalBytes += it.Size
	}
	if err := a.saveUploadSession(sess); err != nil {
		writeErr(w, err)
		return
	}
	a.audit(user.Username, "UPLOAD_SESSION_CREATED", body.Dest, fmt.Sprintf("session=%s files=%d bytes=%d summary=%s", sess.ID, len(sess.Files), sess.TotalBytes, sess.Summary))
	writeJSON(w, 201, map[string]any{"ok": true, "session": sess})
}

func (a *App) handleGetUploadSession(w http.ResponseWriter, r *http.Request) {
	user := mustUser(r)
	sess := a.loadUploadSession(r.PathValue("id"))
	if sess == nil || (sess.Owner != user.Username && !user.hasPerm(mustRoles(r), "users.manage")) {
		notFound(w)
		return
	}
	done := 0
	for _, f := range sess.Files {
		if f.Done {
			done++
		}
	}
	writeJSON(w, 200, map[string]any{"ok": true, "session": sess, "done": done, "total": len(sess.Files)})
}

func (a *App) handleCompleteUploadSessionFile(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.upload") {
		return
	}
	sess := a.loadUploadSession(r.PathValue("id"))
	if sess == nil || sess.Owner != user.Username {
		notFound(w)
		return
	}
	var body struct {
		Rel string `json:"rel"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	f, ok := sess.Files[body.Rel]
	if !ok {
		writeJSON(w, 404, map[string]any{"error": "File not in this session.", "code": "NOT_FOUND"})
		return
	}
	f.Done = true
	if err := a.saveUploadSession(sess); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (a *App) handleDeleteUploadSession(w http.ResponseWriter, r *http.Request) {
	user := mustUser(r)
	sess := a.loadUploadSession(r.PathValue("id"))
	if sess == nil || sess.Owner != user.Username {
		notFound(w)
		return
	}
	_ = os.Remove(a.uploadSessionPath(sess.ID))
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (a *App) handleDownloadZip(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.download") {
		return
	}
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := decodeJSONBody(r, &body, 64<<10); err != nil {
		badJSON(w, err)
		return
	}
	if len(body.Paths) == 0 || len(body.Paths) > 500 {
		writeJSON(w, 400, map[string]any{"error": "Select between 1 and 500 items.", "code": "BAD_REQUEST"})
		return
	}
	type src struct {
		abs, canon string
		dir        bool
	}
	srcs := []src{}
	for _, pth := range body.Paths {
		abs, canon, err := a.resolveLogical(user, roles, pth, false)
		if err != nil {
			continue
		}
		info, err := os.Stat(abs)
		if err != nil {
			continue
		}
		srcs = append(srcs, src{abs, canon, info.IsDir()})
	}
	if len(srcs) == 0 {
		writeJSON(w, 404, map[string]any{"error": "None of the selected items are downloadable.", "code": "NOT_FOUND"})
		return
	}
	name := "download.zip"
	if len(srcs) == 1 && srcs[0].dir {
		name = path.Base(srcs[0].canon) + ".zip"
	}
	name = strings.ReplaceAll(name, `"`, "")
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Header().Set("Cache-Control", "private, no-store")
	zw := zip.NewWriter(w)
	used := map[string]int{}
	arcName := func(n string) string {
		used[n]++
		if used[n] == 1 {
			return n
		}
		ext := path.Ext(n)
		stem := strings.TrimSuffix(n, ext)
		return fmt.Sprintf("%s (%d)%s", stem, used[n], ext)
	}
	count, skipped := 0, 0
	addFile := func(abs, arc string) {
		info, err := os.Stat(abs)
		if err != nil || info.IsDir() {
			skipped++
			return
		}
		f, err := os.Open(abs)
		if err != nil {
			skipped++
			return
		}
		defer f.Close()
		hdr, err := zip.FileInfoHeader(info)
		if err != nil {
			skipped++
			return
		}
		hdr.Name = arcName(arc)
		hdr.Method = zip.Deflate
		out, err := zw.CreateHeader(hdr)
		if err != nil {
			skipped++
			return
		}
		if _, err := io.Copy(out, f); err != nil {
			skipped++
			return
		}
		count++
	}
	for _, s1 := range srcs {
		if !s1.dir {
			addFile(s1.abs, path.Base(s1.canon))
			continue
		}
		_ = filepath.WalkDir(s1.abs, func(pth string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			name := d.Name()
			if strings.HasPrefix(name, ".") {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.IsDir() {
				return nil
			}
			rel, rerr := filepath.Rel(s1.abs, pth)
			if rerr != nil {
				skipped++
				return nil
			}
			addFile(pth, path.Join(s1.canon, filepath.ToSlash(rel)))
			return nil
		})
	}
	_ = zw.Close()
	a.audit(user.Username, "FILES_ZIPPED", fmt.Sprintf("%d item(s)", len(srcs)), fmt.Sprintf("files=%d skipped=%d", count, skipped))
}

func (a *App) handlePin(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.pin") {
		return
	}
	var body struct {
		Path   string `json:"path"`
		Pinned bool   `json:"pinned"`
	}
	if err := decodeJSONBody(r, &body, 16<<10); err != nil {
		badJSON(w, err)
		return
	}
	abs, _, err := a.resolveLogical(user, roles, body.Path, false)
	if err != nil {
		writeErr(w, err)
		return
	}
	if info, serr := os.Stat(abs); serr != nil || info.IsDir() {
		writeJSON(w, 404, map[string]any{"error": "File not found.", "code": "NOT_FOUND"})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	m, err := a.loadMeta()
	if err != nil {
		writeErr(w, err)
		return
	}
	list := m.Favorites[user.Username]
	if body.Pinned && len(list) >= 100 {
		writeJSON(w, 400, map[string]any{"error": "Favorites limit reached (100). Unpin something first.", "code": "BAD_REQUEST"})
		return
	}
	next := []string{}
	if body.Pinned {
		next = append(next, body.Path)
	}
	for _, p := range list {
		if p != body.Path {
			next = append(next, p)
		}
	}
	m.Favorites[user.Username] = next
	if err := a.saveMeta(m); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "pinned": body.Pinned})
}

func (a *App) entriesForPaths(user *User, roles RolesStore, paths []string) []fileEntry {
	out := []fileEntry{}
	for _, p := range paths {
		abs, canon, err := a.resolveLogical(user, roles, p, false)
		if err != nil {
			continue
		}
		info, err := os.Stat(abs)
		if err != nil || info.IsDir() {
			continue
		}
		out = append(out, entryFor(abs, canon, info))
	}
	return out
}

func (a *App) handlePinned(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.browse") {
		return
	}
	m, err := a.loadMeta()
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{
		"entries": a.entriesForPaths(user, roles, m.Favorites[user.Username]),
		"recent":  a.entriesForPaths(user, roles, m.Recent[user.Username]),
	})
}
