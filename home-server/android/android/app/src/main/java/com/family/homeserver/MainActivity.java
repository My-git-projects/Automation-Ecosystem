package com.family.homeserver;

import android.app.DownloadManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.webkit.CookieManager;
import android.webkit.URLUtil;
import android.widget.Toast;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private boolean downloadListenerRegistered = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Download bridge (Phase 2, 2026-12-13): the web UI downloads via plain
        // <a href="/api/files/content?..." download> anchors (card menu + preview
        // modal). Capacitor's WebView ignores those by default (verified on device:
        // tap Download -> nothing saved). Route them through DownloadManager with
        // the WebView cookie jar attached so the home_session cookie authenticates.
        if (!downloadListenerRegistered && getBridge() != null && getBridge().getWebView() != null) {
            downloadListenerRegistered = true;
            getBridge().getWebView().setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
                String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
                // Server serves files via /api/files/content?path=<dir>/<name>, so
                // guessFileName yields "content.png". Prefer the real basename.
                try {
                    String pathParam = Uri.parse(url).getQueryParameter("path");
                    if (pathParam != null && !pathParam.isEmpty()) {
                        String base = pathParam.substring(pathParam.lastIndexOf('/') + 1);
                        if (!base.isEmpty()) fileName = base;
                    }
                } catch (Exception ignored) { }
                DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                String cookies = CookieManager.getInstance().getCookie(url);
                if (cookies != null) {
                    request.addRequestHeader("Cookie", cookies);
                }
                request.addRequestHeader("User-Agent", userAgent);
                request.setTitle(fileName);
                request.setDescription("Home Server download");
                request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "HomeServer/" + fileName);
                DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                if (dm != null) {
                    dm.enqueue(request);
                    Toast.makeText(this, "Downloading " + fileName, Toast.LENGTH_SHORT).show();
                }
            });
        }
    }
}
