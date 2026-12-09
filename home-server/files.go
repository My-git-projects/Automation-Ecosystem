package main

// File manager: logical paths over the storage root.
//   photos/… videos/… docs/… shared/…      family areas (all signed-in users)
//   personal/<username>/…                  owner + admin-permission only
// Streaming upload/download, lazy thumbnail/preview cache (single worker
// mutex, LRU-capped), trash with restore, favorites + recently viewed.

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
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

// resolveLogical maps a logical path to an absolute path, enforcing the
// personal-folder ACL. Returns canonical logical path too.
func (a *App) resolveLogical(user *User, roles RolesStore, logical string) (string, string, error) {
	c, err := cleanLogical(logical)
	if err != nil {
		return "", "", err
	}
	if c == "" {
		return a.cfg.StorageDir, "", nil
	}
	parts := strings.Split(c, "/")
	switch {
	case parts[0] == "personal":
		if len(parts) < 2 {
			return filepath.Join(a.cfg.StorageDir, "personal"), c, nil
		}
		owner := parts[1]
		if owner != user.Username && !user.hasPerm(roles, "files.view_others_personal") {
			return "", "", forbidden("That personal folder belongs to another user.")
		}
		rest := append([]string{}, parts[2:]...)
		elems := append([]string{a.cfg.StorageDir, "personal", owner}, rest...)
		return filepath.Join(elems...), c, nil
	case isArea(parts[0]):
		elems := append([]string{a.cfg.StorageDir, parts[0]}, parts[1:]...)
		return filepath.Join(elems...), c, nil
	default:
		return "", "", &httpError{404, "Folder not found.", "NOT_FOUND"}
	}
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
		writeJSON(w, 200, map[string]any{"path": logical, "entries": entries})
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

	abs, canon, err := a.resolveLogical(user, roles, logical)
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
	writeJSON(w, 200, map[string]any{"path": canon, "entries": entries})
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
		abs, canon, err := a.resolveLogical(user, roles, logical)
		if err != nil {
			return []fileEntry{}
		}
		addRoot(abs, canon)
	}
	out := []fileEntry{}
	visited := 0
	for _, root := range roots {
		_ = filepath.WalkDir(root.abs, func(p string, d os.DirEntry, err error) error {
			if err != nil || len(out) >= 200 || visited > 10000 {
				return nil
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
	abs, canon, err := a.resolveLogical(user, roles, r.URL.Query().Get("path"))
	if err != nil {
		writeErr(w, err)
		return
	}
	f, err := os.Open(abs)
	if err != nil {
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
	name := info.Name()
	ctype := mime.TypeByExtension(filepath.Ext(name))
	// ServeContent handles Range (video seek) and conditional requests.
	http.ServeContent(w, r, name, info.ModTime(), f)
	_ = ctype
}

func (a *App) handleThumb(w http.ResponseWriter, r *http.Request) {
	user, roles := mustUser(r), mustRoles(r)
	if !requirePerm(w, user, roles, "files.browse") {
		return
	}
	abs, canon, err := a.resolveLogical(user, roles, r.URL.Query().Get("path"))
	if err != nil {
		writeErr(w, err)
		return
	}
	info, err := os.Stat(abs)
	if err != nil || info.IsDir() {
		notFound(w)
		return
	}
	sizeClass := r.URL.Query().Get("size")
	if sizeClass != "preview" {
		sizeClass = "thumb"
	}
	ext := strings.ToLower(filepath.Ext(info.Name()))
	if ext == ".webp" {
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
	key := thumbCacheKey(abs, info, sizeClass)
	cachePath := filepath.Join(a.thumbDir(), key+".jpg")
	if _, err := os.Stat(cachePath); err == nil {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
		http.ServeFile(w, r, cachePath)
		return
	}
	// Generate under a single mutex — one decode at a time on this CPU.
	a.thumbMu.Lock()
	defer a.thumbMu.Unlock()
	if _, err := os.Stat(cachePath); err == nil {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
		http.ServeFile(w, r, cachePath)
		return
	}
	if err := a.generateThumb(abs, cachePath, sizeClass); err != nil {
		writeJSON(w, 415, map[string]any{"error": "Preview unavailable for this file.", "code": "NO_PREVIEW"})
		return
	}
	a.pruneThumbCache()
	_ = canon
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	http.ServeFile(w, r, cachePath)
}

func (a *App) thumbDir() string { return filepath.Join(a.cfg.DataDir, "thumbs") }

func thumbCacheKey(abs string, info os.FileInfo, sizeClass string) string {
	h := sha256.Sum256([]byte(fmt.Sprintf("%s|%d|%d|%s", abs, info.ModTime().UnixNano(), info.Size(), sizeClass)))
	return hex.EncodeToString(h[:])
}

const maxThumbPixels = 40_000_000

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
	if cfg.Width*cfg.Height > maxThumbPixels {
		return fmt.Errorf("image too large for thumbnailing")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	img, _, err := image.Decode(f)
	if err != nil {
		return err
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
	encErr := jpeg.Encode(out, resized, &jpeg.Options{Quality: 78})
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

// resizeToWidth: simple bilinear resample, never upscales.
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
	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < dh; y++ {
		sy := float64(y) * float64(sh) / float64(dh)
		y0 := int(sy)
		y1 := y0 + 1
		if y1 >= sh {
			y1 = sh - 1
		}
		fy := sy - float64(y0)
		for x := 0; x < dw; x++ {
			sx := float64(x) * float64(sw) / float64(dw)
			x0 := int(sx)
			x1 := x0 + 1
			if x1 >= sw {
				x1 = sw - 1
			}
			fx := sx - float64(x0)
			c00 := colorAt(src, b.Min.X+x0, b.Min.Y+y0)
			c10 := colorAt(src, b.Min.X+x1, b.Min.Y+y0)
			c01 := colorAt(src, b.Min.X+x0, b.Min.Y+y1)
			c11 := colorAt(src, b.Min.X+x1, b.Min.Y+y1)
			lerp := func(a, bb, cc, dd uint32) uint32 {
				top := float64(a)*(1-fx) + float64(bb)*fx
				bot := float64(cc)*(1-fx) + float64(dd)*fx
				return uint32(top*(1-fy) + bot*fy + 0.5)
			}
			r := lerp(c00[0], c10[0], c01[0], c11[0]) >> 8
			g := lerp(c00[1], c10[1], c01[1], c11[1]) >> 8
			bl := lerp(c00[2], c10[2], c01[2], c11[2]) >> 8
			dst.SetRGBA(x, y, color.RGBA{uint8(r), uint8(g), uint8(bl), 255})
		}
	}
	return dst
}

func colorAt(img image.Image, x, y int) [3]uint32 {
	r, g, b, _ := img.At(x, y).RGBA()
	return [3]uint32{r, g, b}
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
	abs, canon, err := a.resolveLogical(user, roles, body.Path)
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

func (a *App) streamUploadTo(w http.ResponseWriter, r *http.Request, user *User, roles RolesStore, part *multipart.Part, destDirLogical string) {
	dirAbs, dirCanon, err := a.resolveLogical(user, roles, destDirLogical)
	if err != nil {
		writeErr(w, err)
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
	// Personal quota (own folder only).
	if user.QuotaMB > 0 && strings.HasPrefix(dirCanon, "personal/"+user.Username) {
		if dirSize(filepath.Join(a.cfg.StorageDir, "personal", user.Username)) >= int64(user.QuotaMB)*1024*1024 {
			writeJSON(w, 507, map[string]any{"error": "Your personal folder quota is full.", "code": "QUOTA_EXCEEDED"})
			return
		}
	}
	tmpName := fmt.Sprintf(".upload-%s.part", newID())
	tmpAbs := filepath.Join(dirAbs, tmpName)
	out, err := os.Create(tmpAbs)
	if err != nil {
		writeErr(w, err)
		return
	}
	h := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(out, h), part)
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil {
		os.Remove(tmpAbs)
		writeJSON(w, 500, map[string]any{"error": "Upload failed while writing to disk.", "code": "IO_ERROR"})
		return
	}
	finalAbs := filepath.Join(dirAbs, name)
	finalAbs = uniqueAbsPath(finalAbs)
	if err := os.Rename(tmpAbs, finalAbs); err != nil {
		os.Remove(tmpAbs)
		writeErr(w, err)
		return
	}
	finalName := filepath.Base(finalAbs)
	canon := joinLogical(dirCanon, finalName)
	sum := hex.EncodeToString(h.Sum(nil))
	a.audit(user.Username, "FILE_UPLOADED", canon, fmt.Sprintf("size=%d sha256=%s", written, sum[:16]))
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
	abs, canon, err := a.resolveLogical(user, roles, body.Path)
	if err != nil {
		writeErr(w, err)
		return
	}
	if canon == "" || isArea(canon) || canon == "personal" || strings.Count(canon, "/") == 1 && strings.HasPrefix(canon, "personal/") {
		writeJSON(w, 400, map[string]any{"error": "Top-level folders cannot be renamed.", "code": "BAD_REQUEST"})
		return
	}
	dest := filepath.Join(filepath.Dir(abs), newName)
	if _, err := os.Stat(dest); err == nil {
		writeJSON(w, 409, map[string]any{"error": "A file or folder with that name already exists here.", "code": "EXISTS"})
		return
	}
	if err := os.Rename(abs, dest); err != nil {
		writeErr(w, err)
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
	srcAbs, srcCanon, err := a.resolveLogical(user, roles, body.From)
	if err != nil {
		writeErr(w, err)
		return
	}
	dstAbs, dstCanon, err := a.resolveLogical(user, roles, body.ToDir)
	if err != nil {
		writeErr(w, err)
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
	dest := uniqueAbsPath(filepath.Join(dstAbs, filepath.Base(srcAbs)))
	if err := os.Rename(srcAbs, dest); err != nil {
		writeErr(w, err)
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
	for _, p := range body.Paths {
		abs, canon, err := a.resolveLogical(user, roles, p)
		if err != nil {
			continue
		}
		parts := strings.Split(canon, "/")
		if canon == "" || isArea(canon) || canon == "personal" || (len(parts) == 2 && parts[0] == "personal") {
			continue
		}
		info, err := os.Stat(abs)
		if err != nil {
			continue
		}
		id := newID()
		var size int64
		if info.IsDir() {
			size = dirSize(abs)
		} else {
			size = info.Size()
		}
		storedDir := filepath.Join(a.cfg.DataDir, "trash", id)
		if err := os.MkdirAll(storedDir, 0o750); err != nil {
			continue
		}
		stored := filepath.Join(storedDir, info.Name())
		if err := os.Rename(abs, stored); err != nil {
			continue
		}
		items = append(items, trashItem{
			ID: id, Owner: user.Username, OriginalPath: canon, Name: info.Name(),
			StoredPath: stored, TrashedAt: nowStr(), Size: size, IsDir: info.IsDir(),
		})
		a.appendAudit(user.Username, "FILE_TRASHED", canon, fmt.Sprintf("size=%d", size))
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
	out := []trashItem{}
	for _, it := range items {
		if seesAll || it.Owner == user.Username {
			out = append(out, it)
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
	destAbs, _, err := a.resolveLogical(user, roles, it.OriginalPath)
	if err != nil {
		writeErr(w, err)
		return
	}
	_ = os.MkdirAll(filepath.Dir(destAbs), 0o750)
	destAbs = uniqueAbsPath(destAbs)
	if err := os.Rename(it.StoredPath, destAbs); err != nil {
		writeErr(w, err)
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

func (a *App) loadMeta() (userMeta, error) {
	var m userMeta
	if err := readJSON(a.metaPath(), &m); err != nil {
		if os.IsNotExist(err) {
			return userMeta{Favorites: map[string][]string{}, Recent: map[string][]string{}}, nil
		}
		return m, err
	}
	if m.Favorites == nil {
		m.Favorites = map[string][]string{}
	}
	if m.Recent == nil {
		m.Recent = map[string][]string{}
	}
	return m, nil
}

func (a *App) saveMeta(m userMeta) error { return writeJSONAtomic(a.metaPath(), m) }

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
	if _, _, err := a.resolveLogical(user, roles, body.Path); err != nil {
		writeErr(w, err)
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
		abs, canon, err := a.resolveLogical(user, roles, p)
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
