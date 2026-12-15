package main

// Centrino update bridge: the server hosts the latest Android APK plus a
// small update.json (versionCode/versionName/notes) under
// <DataDir>/appupdate/. GET /api/app/update reports the latest version;
// GET /api/app/latest.apk downloads it. The Android app checks on launch
// and on resume and force-updates when the served versionCode is newer.
// Release flow: copy home-server-vX.apk to appupdate/latest.apk and write
// update.json there (see deploy notes in README / git history).

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
)

type appUpdateInfo struct {
	VersionCode int    `json:"versionCode"`
	VersionName string `json:"versionName"`
	Notes       string `json:"notes"`
	Force       bool   `json:"force"`
	ApkFileName string `json:"apkFileName"`
}

func (a *App) appUpdateDir() string { return filepath.Join(a.cfg.DataDir, "appupdate") }

func (a *App) loadAppUpdate() (appUpdateInfo, bool) {
	var info appUpdateInfo
	b, err := os.ReadFile(filepath.Join(a.appUpdateDir(), "update.json"))
	if err != nil {
		return info, false
	}
	if err := json.Unmarshal(b, &info); err != nil {
		logf("WARNING: appupdate/update.json unreadable (%v)", err)
		return info, false
	}
	if info.ApkFileName == "" && info.VersionName != "" {
		info.ApkFileName = "home-server-v" + info.VersionName + ".apk"
	}
	return info, true
}

func (a *App) handleAppUpdate(w http.ResponseWriter, r *http.Request) {
	info, ok := a.loadAppUpdate()
	if !ok {
		writeJSON(w, 200, map[string]any{"available": false})
		return
	}
	writeJSON(w, 200, map[string]any{
		"available":   true,
		"versionCode": info.VersionCode,
		"versionName": info.VersionName,
		"notes":       info.Notes,
		"force":       info.Force,
		"apkFileName": info.ApkFileName,
	})
}

func (a *App) handleAppLatestApk(w http.ResponseWriter, r *http.Request) {
	info, _ := a.loadAppUpdate()
	name := info.ApkFileName
	if name == "" {
		name = "home-server-latest.apk"
	}
	path := filepath.Join(a.appUpdateDir(), "latest.apk")
	f, err := os.Open(path)
	if err != nil {
		notFound(w)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		notFound(w)
		return
	}
	w.Header().Set("Content-Disposition", "attachment; filename=\""+name+"\"")
	w.Header().Set("Content-Type", "application/vnd.android.package-archive")
	http.ServeContent(w, r, name, st.ModTime(), f)
}
