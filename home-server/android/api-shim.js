/* Android-only transport shim (injected into the bundled www/index.html by
   sync-www.ps1; never present on the website). The React app calls the API
   with plain fetch/XHR. Chromium's shouldInterceptRequest cannot forward
   POST bodies, so non-GET fetch calls and file uploads are routed through
   the native ApiProxy plugin; GETs keep using fetch and are forwarded by
   the MainActivity interception proxy. No-ops entirely when the plugin is
   absent (website). */
(function () {
  try {
    var plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.ApiProxy;
    if (!plugin || typeof plugin.fetchNative !== 'function') return;

    var origFetch = window.fetch.bind(window);

    /* Bundled-app stability (2026-12-15 stress fixes):
       - /api/ui-version: answer with the bundled build's own version so the
         livefix hard-reload poller never force-reloads the APK shell
         (the placeholder "__HOME_UI_VERSION__" only matches when the server
         stamps it; comparing against the real server version caused a
         perpetual 30s reload loop landing back on the portal).
       - /api/status + /api/admin/audit GETs: 10s in-shim cache to tame the
         livefix 2s portal polling without forking live code. */
    var getCache = {};
    function shimmedGet(url) {
      var now = Date.now();
      var hit = getCache[url];
      if (hit && now - hit.at < 10000) {
        return Promise.resolve(new Response(hit.text, { status: hit.status, headers: { 'Content-Type': 'application/json' } }));
      }
      return origFetch(url, { credentials: 'include' }).then(function (res) {
        var clone = res.clone();
        clone.text().then(function (t) { getCache[url] = { at: Date.now(), status: res.status, text: t }; }).catch(function () { /* ignore */ });
        return res;
      });
    }

    /* Native back-button hook (MainActivity.onBackPressed delegates here):
       consumes back when a modal / user-action menu / card menu is open;
       otherwise returns false so native history-back / double-back-exit
       logic takes over. */
    window.__homeHandleBack = function () {
      try {
        var open = document.querySelector('#actionBackdrop.open, #previewBackdrop.open, #wifiQrBackdrop.open, #permBackdrop.open');
        if (open) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return true;
        }
        var um = document.getElementById('userActionMenu');
        if (um && !um.hidden) { um.hidden = true; return true; }
        if (document.querySelector('.file-card.menu-open')) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return true;
        }
        return false;
      } catch (e) { return false; }
    };

    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var method = (((init && init.method) || (input && input.method) || 'GET') + '').toUpperCase();
      if (method === 'GET' && url === '/api/ui-version') {
        return Promise.resolve(new Response(
          JSON.stringify({ version: window.__homeUiVersion || 'bundled' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (method === 'GET' && (url === '/api/status' || url.indexOf('/api/admin/audit') === 0)) {
        return shimmedGet(url);
      }
      if (url.indexOf('/api/') === 0 && method !== 'GET' && method !== 'HEAD') {
        var headers = {};
        try { new Headers((init && init.headers) || {}).forEach(function (v, k) { headers[k] = v; }); } catch (e) { /* ignore */ }
        var body = init && init.body !== undefined ? String(init.body) : null;
        return plugin.fetchNative({ method: method, path: url, headers: headers, body: body })
          .then(function (res) {
            return new Response(res.body || '', { status: res.status, headers: { 'Content-Type': 'application/json' } });
          });
      }
      return origFetch(input, init);
    };

    var OrigXHR = window.XMLHttpRequest;
    function ShimXHR() {
      this._headers = {};
      this.upload = {};
      this.status = 0;
      this.responseText = '';
      this.withCredentials = false;
    }
    ShimXHR.prototype.open = function (method, url) { this._method = method; this._url = url; };
    ShimXHR.prototype.setRequestHeader = function (k, v) { this._headers[k] = v; };
    ShimXHR.prototype.abort = function () {
      this._aborted = true;
      if (this._real) { try { this._real.abort(); } catch (e) { /* ignore */ } }
      if (this.onabort) this.onabort();
    };
    ShimXHR.prototype.send = function (body) {
      var self = this;
      var isUpload = body instanceof FormData && String(this._url).indexOf('/api/files/upload') === 0;
      if (!isUpload || typeof plugin.beginUpload !== 'function') {
        var x = new OrigXHR();
        x.open(this._method, this._url);
        x.withCredentials = this.withCredentials;
        for (var k in this._headers) x.setRequestHeader(k, this._headers[k]);
        x.upload.onprogress = function (e) { if (self.upload.onprogress) self.upload.onprogress(e); };
        x.onload = function () { self.status = x.status; self.responseText = x.responseText; if (self.onload) self.onload(); };
        x.onerror = function () { if (self.onerror) self.onerror(); };
        x.onabort = function () { if (self.onabort) self.onabort(); };
        this._real = x;
        x.send(body);
        return;
      }
      var file = null, path = '';
      body.forEach(function (v, key) { if (key === 'file') file = v; if (key === 'path') path = v; });
      if (!file) { if (self.onerror) self.onerror(); return; }
      plugin.beginUpload({ path: path, filename: file.name }).then(function () {
        var CHUNK = 256 * 1024, offset = 0;
        function step() {
          if (self._aborted) return;
          if (offset >= file.size) {
            plugin.finishUpload().then(function (res) {
              if (self._aborted) return;
              self.status = res.status;
              self.responseText = res.body || '';
              if (self.onload) self.onload();
            }).catch(function () { if (!self._aborted && self.onerror) self.onerror(); });
            return;
          }
          var slice = file.slice(offset, offset + CHUNK);
          var rd = new FileReader();
          rd.onload = function () {
            var s = String(rd.result || '');
            var b64 = s.indexOf(',') >= 0 ? s.slice(s.indexOf(',') + 1) : s;
            plugin.appendUpload({ data: b64 }).then(function () {
              offset += slice.size;
              if (self.upload.onprogress) self.upload.onprogress({ lengthComputable: true, loaded: offset, total: file.size });
              step();
            }).catch(function () { if (!self._aborted && self.onerror) self.onerror(); });
          };
          rd.onerror = function () { if (!self._aborted && self.onerror) self.onerror(); };
          rd.readAsDataURL(slice);
        }
        step();
      }).catch(function () { if (self.onerror) self.onerror(); });
    };
    window.XMLHttpRequest = ShimXHR;
  } catch (e) { /* website / no plugin: leave fetch/XHR untouched */ }
})();
