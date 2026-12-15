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
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var method = (((init && init.method) || (input && input.method) || 'GET') + '').toUpperCase();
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
