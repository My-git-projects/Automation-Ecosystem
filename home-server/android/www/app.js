/* Home Server frontend — vanilla JS, no build step. */
(function () {
  'use strict';

  var state = {
    me: null,
    perms: new Set(),
    view: 'portal',
    path: '',
    entries: [],
    favSet: new Set(),
    selected: new Set(),
    trashSelected: new Set(),
    allPerms: [],
    permTarget: null,
    rolesData: null,
    adminTab: 'users',
    notesScope: 'personal',
    transferActive: false,
    activeDownloads: 0,
    lastBandwidthBps: 0,
    sysPollStarted: false,
    auditEntries: [],
    auditPage: 0,
    notifPage: 0,
    notesPage: 0,
    trashPage: 0,
    sysVisibleToAll: false
  };

  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var has = function (p) { return state.perms.has(p); };
  var contentUrl = function (p) { return '/api/files/content?path=' + encodeURIComponent(p); };
  var entryModTimes = {}; // path -> ISO modTime (for cache-busting thumb URLs)
  function entryModTimeOf(m) {
    if (!m) return 0;
    var t = typeof m === 'number' ? m : Date.parse(m);
    return (isNaN(t) || t <= 0) ? 0 : Math.floor(t / 1000);
  }
  var thumbUrl = function (p, size, modTime) {
    var mt = entryModTimeOf(modTime);
    return '/api/files/thumb?path=' + encodeURIComponent(p) + '&size=' + (size || 'thumb') + (mt ? '&v=' + mt : '');
  };

  /* Day (neo-brutalist) / night (glass) theme toggle — choice persists
     per browser in localStorage; first visit follows prefers-color-scheme
     (handled by the inline head script setting window.__homeTheme). */
  var SUN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  var MOON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  function applyTheme(t, persist) {
    document.documentElement.setAttribute('data-theme', t);
    var link = document.getElementById('themeStylesheet');
    if (link) link.href = '/styles-' + t + '.css?v=' + window.__homeUiVersion;
    if (persist) { try { localStorage.setItem('home-theme', t); } catch (e) {} }
    var btn = document.getElementById('themeToggle');
    if (btn) {
      var night = t === 'night';
      btn.innerHTML = night ? SUN_SVG : MOON_SVG;
      btn.setAttribute('aria-pressed', night ? 'true' : 'false');
      var label = night ? 'Switch to day mode' : 'Switch to night mode';
      btn.setAttribute('aria-label', label);
      btn.title = label;
    }
    window.__homeTheme = t;
  }
  (function initThemeToggle() {
    var btn = document.getElementById('themeToggle');
    if (!btn) return;
    applyTheme(window.__homeTheme === 'night' ? 'night' : 'day', false);
    btn.addEventListener('click', function () {
      applyTheme(window.__homeTheme === 'night' ? 'day' : 'night', true);
    });
  })();

  var toastTimer = null;
  function toast(msg, isError) {
    var t = $('toast');
    var hasMark = /^[✓⚠!]/.test(msg);
    t.textContent = (hasMark ? '' : (isError ? '\u26A0 ' : '\u2713 ')) + msg;
    t.setAttribute('role', isError ? 'alert' : 'status');
    t.classList.toggle('error', !!isError);
    t.classList.toggle('success', !isError);
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 3400);
  }

  /* -------- modal helpers: focus in, trap, Escape, restore (exam U-X3) -------- */
  var lastModalTrigger = null;
  function modalFocusables(container) {
    return Array.prototype.slice.call(container.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter(function (el) { return el.offsetParent !== null; });
  }
  function openModal(backdrop, focusEl) {
    lastModalTrigger = document.activeElement;
    backdrop.classList.add('open');
    var t = focusEl || backdrop.querySelector('input, button');
    if (t) t.focus();
  }
  function closeModal(backdrop) {
    backdrop.classList.remove('open');
    if (lastModalTrigger && document.contains(lastModalTrigger)) lastModalTrigger.focus();
  }
  document.addEventListener('keydown', function (e) {
    var order = ['updateLogBackdrop', 'actionBackdrop', 'previewBackdrop', 'wifiQrBackdrop', 'permBackdrop'];
    var open = null;
    for (var i = 0; i < order.length; i++) {
      var bd = document.getElementById(order[i]);
      if (bd && bd.classList.contains('open')) { open = bd; break; }
    }
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (open.id === 'previewBackdrop') { $('previewBody').innerHTML = ''; }
      closeModal(open);
      return;
    }
    if (e.key === 'Tab') {
      var items = modalFocusables(open);
      if (!items.length) return;
      var first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  /* -------- update log (what's new) -------- */
  var APP_UI_VERSION = '1.1.1';
  // Latest version only, by policy: What's New never accumulates history
  // (in the app or on the website). Replace this entry on each release.
  var UPDATE_LOG = [
    { version: '1.1.1', date: '2026-12-19', changes: [
      'Opened folders no longer fail to load on the server: a crash in background preview generation was fixed.',
      'After this update the site reloads its own files once, so an old cached page cannot stick around.'
    ]}
  ];
  function inAppShell() {
    try { return !!(window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.ServerConfig); } catch (e) { return false; }
  }
  function promptNativeUpdate() {
    try {
      var plug = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.ServerConfig;
      if (plug && plug.promptUpdate) plug.promptUpdate();
    } catch (e) { /* native prompt unavailable */ }
  }
  function renderUpdateLog() {
    var body = $('updateLogBody'); if (!body) return;
    if (inAppShell()) {
      var upNow = window.__pendingAppUpdate;
      if (upNow && upNow.versionName && semverNewer(upNow.versionName, APP_UI_VERSION)) {
        body.innerHTML = '<div class="update-entry"><h3>App update available - v' + esc(upNow.versionName) + '</h3><p>' + esc(upNow.notes || '').replace(/\n/g, '<br>') + '</p><p style="margin-top:1rem"><button type="button" class="btn primary" id="updateLogActionBtn">Update now</button></p></div>';
        var ab1 = $('updateLogActionBtn');
        if (ab1) ab1.addEventListener('click', promptNativeUpdate);
      } else {
        var cur = UPDATE_LOG.filter(function (e) { return e.version === APP_UI_VERSION; })[0] || UPDATE_LOG[0];
        body.innerHTML = '<div class="update-entry"><h3>App version ' + esc(cur.version) + ' <span class="muted small">' + esc(cur.date) + '</span></h3><ul>' + cur.changes.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul><p style="margin-top:1rem"><button type="button" class="btn primary" id="updateLogActionBtn" disabled>You have the latest version</button></p></div>';
      }
      return;
    }
    var latest = UPDATE_LOG[0];
    body.innerHTML = '<p class="muted small" style="margin-top:0">Website updates</p>' +
      '<div class="update-entry"><h3>Version ' + esc(latest.version) + ' <span class="muted small">' + esc(latest.date) + '</span></h3><ul>' +
      latest.changes.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul></div>';
  }
  function openUpdateLog() { renderUpdateLog(); openModal($('updateLogBackdrop'), $('updateLogClose')); }
  function maybeShowWhatsNew() {
    var seen = null;
    try { seen = localStorage.getItem('hs-seen-ui-version'); } catch (e) {}
    if (seen !== APP_UI_VERSION) {
      try { localStorage.setItem('hs-seen-ui-version', APP_UI_VERSION); } catch (e) {}
      openUpdateLog();
    }
  }
  var whatsBtn = $('whatsNewBtn');
  if (whatsBtn) { whatsBtn.textContent = "What's new"; whatsBtn.addEventListener('click', openUpdateLog); }
  var ulClose = $('updateLogClose');
  if (ulClose) ulClose.addEventListener('click', function () { closeModal($('updateLogBackdrop')); });
  var ulBd = $('updateLogBackdrop');
  if (ulBd) ulBd.addEventListener('click', function (e) { if (e.target === this) closeModal(this); });

  /* Centrino update bridge (web side): if the server advertises a newer
     app version, show a Portal banner + a What's-new entry, and pop the
     update log once per login session until updated. */
  function semverNewer(a, b) {
    var pa = String(a || '').split('.').map(Number), pb = String(b || '').split('.').map(Number);
    for (var i = 0; i < 3; i++) { var d = (pa[i] || 0) - (pb[i] || 0); if (d) return d > 0; }
    return false;
  }
  function checkWebAppUpdate(fromLogin) {
    if (!inAppShell()) return; // APK updates are never surfaced on the website itself
    cachedGet('appupdate|', '/api/app/update', 60000).then(function (info) {
      var wb0 = $('whatsNewBtn');
      if (!info || !info.available || !semverNewer(info.versionName, APP_UI_VERSION)) {
        if (wb0) wb0.classList.remove('has-update');
        return;
      }
      if (wb0) wb0.classList.add('has-update');
      window.__pendingAppUpdate = info;
      if (fromLogin) {
        var key = 'hs-update-prompted-' + info.versionName, seen = false;
        try { seen = sessionStorage.getItem(key) === '1'; if (!seen) sessionStorage.setItem(key, '1'); } catch (e) {}
        if (!seen) openUpdateLog();
      }
    }).catch(function () { /* banner is progressive enhancement */ });
  }

  /* -------- generic action modal: replaces prompt()/confirm() (exam U-X1) -------- */
  var actionOnConfirm = null;
  function setActionError(msg) {
    var e = $('actionError');
    if (msg) { e.textContent = msg; e.classList.remove('hidden'); } else { e.classList.add('hidden'); }
  }
  function openActionModal(opts) {
    $('actionTitle').textContent = opts.title;
    var body = $('actionBody');
    body.innerHTML = '';
    if (opts.build) opts.build(body);
    setActionError('');
    var confirmBtn = $('actionConfirm');
    confirmBtn.textContent = opts.confirmLabel || 'Confirm';
    confirmBtn.className = 'btn ' + (opts.danger ? 'danger' : 'primary');
    confirmBtn.disabled = !!opts.confirmDisabled;
    actionOnConfirm = opts.onConfirm || null;
    var first = body.querySelector('input') || confirmBtn;
    openModal($('actionBackdrop'), first);
  }
  function closeActionModal() { closeModal($('actionBackdrop')); }
  $('actionForm').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!actionOnConfirm) { closeActionModal(); return; }
    var r = actionOnConfirm($('actionBody'));
    if (r === false) return; // validation failed; modal stays open
    closeActionModal();
  });
  $('actionCancel').addEventListener('click', closeActionModal);
  $('actionBackdrop').addEventListener('click', function (e) { if (e.target === this) closeActionModal(); });
  function confirmAction(title, message, confirmLabel, danger, onConfirm) {
    openActionModal({
      title: title, confirmLabel: confirmLabel, danger: danger,
      build: function (body) {
        var p = document.createElement('p');
        p.className = 'muted';
        p.textContent = message;
        body.appendChild(p);
      },
      onConfirm: function () { onConfirm(); }
    });
  }
  function logicalParentStr(p) {
    var i = p.lastIndexOf('/');
    return i < 0 ? '' : p.slice(0, i);
  }
  function openMovePicker(fromPathOrPaths) {
    var fromPaths = Array.isArray(fromPathOrPaths) ? fromPathOrPaths.slice() : [fromPathOrPaths];
    var fromPath = fromPaths[0] || '';
    var picker = { path: logicalParentStr(fromPath) };
    openActionModal({
      title: fromPaths.length > 1 ? 'Move ' + fromPaths.length + ' items' : 'Move file',
      confirmLabel: 'Move here',
      build: function (body) {
        body.innerHTML = '<p class="muted small">Destination folder: <strong id="moveCurrent"></strong></p>' +
          '<div id="moveDirList" style="display:flex;flex-direction:column;gap:0.4rem;max-height:260px;overflow:auto"></div>';
        renderMoveDirs();
      },
      onConfirm: function () {
        if (!picker.path || picker.path === 'personal') { setActionError('Pick a folder inside an area.'); return false; }
        var chain = Promise.resolve();
        fromPaths.forEach(function (fp) {
          chain = chain.then(function () { return apiJSON('/api/files/move', 'POST', { from: fp, toDir: picker.path }); });
        });
        chain.then(function () { toast(fromPaths.length > 1 ? 'Moved ' + fromPaths.length + ' items' : 'Moved'); state.selected.clear(); loadFiles(state.path); })
          .catch(function (e) { toast(e.message, true); });
      }
    });
    function renderMoveDirs() {
      var label = $('moveCurrent');
      var list = $('moveDirList');
      if (!label || !list) return;
      label.textContent = picker.path || 'Home — choose an area';
      $('actionConfirm').disabled = !picker.path || picker.path === 'personal';
      api('/api/files?path=' + encodeURIComponent(picker.path)).then(function (data) {
        var dirs = (data.entries || []).filter(function (en) { return en.type === 'dir'; });
        var html = '';
        if (picker.path) html += '<button type="button" class="btn small-btn" data-move-up="1" style="justify-content:flex-start">Up one level</button>';
        html += dirs.map(function (d) {
          return '<button type="button" class="btn small-btn" data-move-dir="' + esc(d.path) + '" style="justify-content:flex-start">' + svgIcon('folder') + esc(d.name) + '</button>';
        }).join('');
        if (!dirs.length) html += '<p class="muted small">No subfolders here.</p>';
        list.innerHTML = html;
        list.querySelectorAll('[data-move-dir]').forEach(function (b) {
          b.addEventListener('click', function () { picker.path = b.dataset.moveDir; renderMoveDirs(); });
        });
        var up = list.querySelector('[data-move-up]');
        if (up) up.addEventListener('click', function () { picker.path = logicalParentStr(picker.path); renderMoveDirs(); });
      }).catch(function (e) { setActionError(e.message); });
    }
  }

  function loginRedirect() {
    var next = location.pathname + location.search;
    location.replace('/login.html?next=' + encodeURIComponent(next));
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = Object.assign({}, opts.headers || {});
    headers['X-Home-App'] = '1';
    var init = { method: opts.method || 'GET', headers: headers, credentials: 'same-origin' };
    if (opts.body !== undefined) init.body = opts.body;
    return fetch(path, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (r.status === 401 && path.indexOf('/api/auth/') !== 0) { loginRedirect(); throw new Error('Signed out.'); }
        if (r.status === 403 && data.code === 'PASSWORD_CHANGE_REQUIRED') {
          showView('profile');
          toast('You must change your password first.', true);
          throw new Error(data.error);
        }
        if (!r.ok) {
          var e = new Error(data.error || ('Request failed (' + r.status + ')'));
          e.status = r.status; e.code = data.code;
          throw e;
        }
        if (init.method !== 'GET' && init.method !== 'HEAD') {
          // Any successful mutation invalidates the nav caches it can affect.
          invalidateGetCache('status|'); invalidateGetCache('pinned|');
          if (path.indexOf('/api/files') === 0) { invalidateGetCache('files|'); invalidateGetCache('trash|'); }
          else if (path.indexOf('/api/notes') === 0) invalidateGetCache('notes|');
          else if (path.indexOf('/api/links') === 0) invalidateGetCache('links|');
          else if (path.indexOf('/api/admin') === 0) { invalidateGetCache('users|'); invalidateGetCache('roles|'); invalidateGetCache('adminnotif|'); invalidateGetCache('audit|'); invalidateGetCache('auditrecent|'); }
          else if (path.indexOf('/api/notifications') === 0) invalidateGetCache('bell|');
          else if (path.indexOf('/api/settings') === 0) invalidateGetCache('wifi|');
        }
        return data;
      });
    });
  }
  function apiJSON(path, method, obj) {
    return api(path, { method: method, headers: { 'Content-Type': 'application/json' }, body: obj ? JSON.stringify(obj) : undefined });
  }

  /* -------- nav perf: GET cache (TTL) + in-flight dedupe + mutation invalidation -------- */
  var getCache = {};    // key -> {at, data}
  var getInflight = {}; // key -> Promise
  function cachedGet(key, path, ttlMs, force) {
    var hit = getCache[key];
    if (!force && hit && (Date.now() - hit.at) < ttlMs) return Promise.resolve(hit.data);
    if (!force && getInflight[key]) return getInflight[key];
    var p = api(path).then(function (data) {
      getCache[key] = { at: Date.now(), data: data };
      delete getInflight[key];
      return data;
    }, function (e) { delete getInflight[key]; throw e; });
    getInflight[key] = p;
    return p;
  }
  function invalidateGetCache(prefix) {
    Object.keys(getCache).forEach(function (k) { if (!prefix || k.indexOf(prefix) === 0) delete getCache[k]; });
  }

  function fmtSize(bytes) {
    if (bytes == null) return '';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0, v = bytes;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return (i === 0 ? String(Math.round(v)) : v.toFixed(v >= 100 ? 0 : 1)) + ' ' + units[i];
  }
  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d) ? iso : d.toLocaleString();
  }
  var ICON_PATHS = {
    home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
    video: '<rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="m10 9.5 5 2.5-5 2.5z" fill="currentColor" stroke="none"/>',
    doc: '<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4"/><path d="M9 12h6M9 16h6"/>',
    pdf: '<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4"/><text x="9" y="17" font-size="5.2" fill="currentColor" stroke="none" font-weight="700">PDF</text>',
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    archive: '<rect x="3" y="3" width="18" height="5" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M10 12h4"/>',
    lock: '<rect x="4.5" y="11" width="15" height="9.5" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/><circle cx="12" cy="15.7" r="1.3" fill="currentColor" stroke="none"/>',
    users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.7-3.4 3.3-5 6.5-5s5.8 1.6 6.5 5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.6M18.6 15.4c1.6.7 2.6 2.1 3 4.6"/>',
    flask: '<path d="M9.5 3h5"/><path d="M10.5 3v5.2L4.8 18a2 2 0 0 0 1.8 3h10.8a2 2 0 0 0 1.8-3L13.5 8.2V3"/><path d="M7.8 14.5h8.4"/>',
    pin: '<path d="M12 21.5s-6.8-5.4-6.8-10.8a6.8 6.8 0 0 1 13.6 0C18.8 16.1 12 21.5 12 21.5z"/><circle cx="12" cy="10.5" r="2.4"/>',
    download: '<path d="M12 3v11"/><path d="m7 10 5 5 5-5"/><path d="M4 20h16"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
    edit: '<path d="M12 20h9"/><path d="M16.6 3.6a2.1 2.1 0 0 1 3 3L7.5 18.7 3.5 19.7l1-4z"/>',
    move: '<path d="m5 9-3 3 3 3"/><path d="m9 5 3-3 3 3"/><path d="m15 19-3 3-3-3"/><path d="m19 9 3 3-3 3"/><path d="M2 12h20"/><path d="M12 2v20"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/>',
    more: '<circle cx="12" cy="5" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.6" fill="currentColor" stroke="none"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7.1l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7.1l1.7-1.7"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    home2: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>',
    sparkle: '<path d="M12 2l2.1 7.9L22 12l-7.9 2.1L12 22l-2.1-7.9L2 12l7.9-2.1z" fill="currentColor" stroke="none"/>',
    upload: '<path d="M12 16V4"/><path d="m6.5 9.5 5.5-5.5 5.5 5.5"/><path d="M4 20h16"/>',
    list: '<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="7" cy="6" r="1" fill="currentColor"/><circle cx="7" cy="12" r="1" fill="currentColor"/><circle cx="7" cy="18" r="1" fill="currentColor"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    wifi: '<path d="M2.5 9a15 15 0 0 1 19 0"/><path d="M5.5 12.5a10.5 10.5 0 0 1 13 0"/><path d="M8.6 15.8a6 6 0 0 1 6.8 0"/><circle cx="12" cy="19.4" r="1.1" fill="currentColor" stroke="none"/>'
  };
  function svgIcon(name, cls) {
    cls = cls || '';
    return '<svg class="ic ' + cls + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICON_PATHS[name] || ICON_PATHS.doc) + '</svg>';
  }
  function kindFor(name) {
    var ext = (name.split('.').pop() || '').toLowerCase();
    if (['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v'].indexOf(ext) >= 0) return { icon: 'video', cls: 'ic-video' };
    if (['mp3', 'wav', 'flac', 'ogg'].indexOf(ext) >= 0) return { icon: 'music', cls: 'ic-video' };
    if (ext === 'pdf') return { icon: 'pdf', cls: '' };
    if (['zip', 'rar', '7z', 'tar', 'gz'].indexOf(ext) >= 0) return { icon: 'archive', cls: 'ic-shared' };
    if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].indexOf(ext) >= 0) return { icon: 'image', cls: 'ic-photo' };
    return { icon: 'doc', cls: 'ic-doc' };
  }
  function iconFor(name) {
    var k = kindFor(name);
    return svgIcon(k.icon, k.cls);
  }
  function folderIconFor(e) {
    var seg = (e.path || e.name || '').split('/')[0].toLowerCase();
    var byName = (e.name || '').toLowerCase();
    var key = seg;
    if (key !== 'photos' && key !== 'videos' && key !== 'docs' && key !== 'shared' && key !== 'personal') key = byName;
    if (key === 'photos' || key === 'photo' || key === 'pictures') return { icon: 'image', cls: 'ic-photo' };
    if (key === 'videos' || key === 'video' || key === 'movies') return { icon: 'video', cls: 'ic-video' };
    if (key === 'docs' || key === 'documents' || key === 'doc') return { icon: 'doc', cls: 'ic-doc' };
    if (key === 'shared') return { icon: 'users', cls: 'ic-shared' };
    if (key === 'personal') return { icon: 'lock', cls: 'ic-lock' };
    return { icon: 'folder', cls: 'ic-shared' };
  }
  function isImage(name) { return ['jpg', 'jpeg', 'png', 'gif', 'webp'].indexOf((name.split('.').pop() || '').toLowerCase()) >= 0; }
  function isVideo(name) { return ['mp4', 'webm', 'mov', 'm4v'].indexOf((name.split('.').pop() || '').toLowerCase()) >= 0; }

  /* ---------------- navigation ---------------- */
  function setNavHidden(view, hidden) {
    document.querySelectorAll('[data-view="' + view + '"]').forEach(function (el) { el.hidden = hidden; });
  }

  function canAccessView(name) {
    if (name === 'files') return has('files.browse');
    if (name === 'notes') return has('notes.read');
    if (name === 'trash') return has('files.delete') || has('files.restore') || has('files.permanent_delete');
    if (name === 'admin') return has('users.manage') || has('roles.manage') || has('audit.view') || has('notifications.manage');
    return true; // portal, profile
  }

  
  /* -------- history navigation: Back traverses views/folders in-app -------- */
  /* FR-1 (p7): stateful navigation — per-user device-session slice of
     view + files path/page/query + admin tab, restored after reload.
     D1 default: sessionStorage only (per browser tab session, per user),
     validated/clamped on restore; server never sees it. */
  function navSliceKey() { return 'hs-nav-v1:' + (state.me && state.me.username ? state.me.username : 'anon'); }
  function navStateObj() {
    return {
      view: state.view,
      path: state.view === 'files' ? (state.path || '') : '',
      page: state.view === 'files' ? (state.filesPage || 0) : 0,
      q: state.view === 'files' && $('fileSearch') ? $('fileSearch').value : '',
      adminTab: state.adminTab || 'users'
    };
  }
  function saveNavSlice() {
    if (!state.me) return;
    try { sessionStorage.setItem(navSliceKey(), JSON.stringify(navStateObj())); } catch (e) {}
  }
  function loadNavSlice() {
    try {
      var raw = sessionStorage.getItem(navSliceKey());
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || typeof s !== 'object') return null;
      var views = ['portal', 'files', 'notes', 'trash', 'admin', 'profile'];
      if (views.indexOf(s.view) < 0) return null;
      if (typeof s.path !== 'string') s.path = '';
      s.page = Math.max(0, parseInt(s.page, 10) || 0);
      if (typeof s.q !== 'string') s.q = '';
      if (['users', 'roles', 'audit', 'notif'].indexOf(s.adminTab) < 0) s.adminTab = 'users';
      return s;
    } catch (e) { return null; }
  }
  function applyNavSlice(s) {
    if (!s) return false;
    if (!canAccessView(s.view)) return false;
    state.path = s.path || '';
    state.filesPage = s.page || 0;
    state.adminTab = s.adminTab || state.adminTab;
    if ($('fileSearch')) $('fileSearch').value = s.q || '';
    return true;
  }
  function pushNavState() {
    saveNavSlice();
    try {
      if (JSON.stringify(history.state || {}) !== JSON.stringify(navStateObj())) {
        history.pushState(navStateObj(), '');
      }
    } catch (e) { /* history unavailable (file://) - navigation still works */ }
  }
  try { history.replaceState(navStateObj(), ''); } catch (e) {}
  window.addEventListener('popstate', function (e) {
    var bd = $('previewBackdrop');
    if (bd && bd.classList.contains('open')) { $('previewBody').innerHTML = ''; closeModal(bd); }
    var st = e.state || { view: 'portal', path: '' };
    if (st.path != null) state.path = st.path || '';
    if (st.page != null) state.filesPage = Math.max(0, parseInt(st.page, 10) || 0);
    if (st.adminTab) state.adminTab = st.adminTab;
    if (st.q != null && $('fileSearch')) $('fileSearch').value = st.q;
    showView(st.view || 'portal', true);
    saveNavSlice();
  });
  function showView(name, fromPop) {
    if (!canAccessView(name)) {
      toast('You do not have access to that section.', true);
      name = 'portal';
    }
    state.view = name;
    updateFabVisibility();
    ['portal', 'files', 'notes', 'trash', 'admin', 'profile'].forEach(function (v) {
      $('view-' + v).hidden = v !== name;
    });
    document.querySelectorAll('#mainNav button, .bottom-nav [data-view]').forEach(function (b) {
      b.classList.toggle('active', b.dataset.view === name);
    });
    if (name === 'portal') loadPortal();
    if (name === 'notes') loadNotesList();
    if (name === 'files') { loadFiles(state.path, false, true); checkPendingUploadSession(); }
    if (name === 'trash') loadTrash();
    if (name === 'admin') {
      if (state.adminTab === 'users' && !has('users.manage')) {
        state.adminTab = has('roles.manage') ? 'roles' : 'notif';
      }
      loadAdminTab(state.adminTab);
    }
    if (!fromPop) pushNavState();
  }
  document.querySelectorAll('#mainNav button').forEach(function (b) {
    b.addEventListener('click', function () { showView(b.dataset.view); });
  });
  document.querySelectorAll('.bottom-nav [data-view]').forEach(function (b) {
    b.addEventListener('click', function () { showView(b.dataset.view); });
  });

  $('logoutBtn').addEventListener('click', function () {
    // Confirmation first: a stray tap on the small topbar power icon must
    // not instantly exit the portal window back to the sign-in screen.
    confirmAction('Log out?', 'You will need to sign in again to continue.', 'Log out', true, function () {
      api('/api/auth/logout', { method: 'POST' }).catch(function () {}).then(function () {
        location.replace('/login.html');
      });
    });
  });

  /* ---------------- portal ---------------- */
  function ecoTileHTML(link, eco) {
    var online = eco && eco.online;
    var target = (link.url || '').replace(/\/+$/, '') + '/login.html';
    return '<a class="eco-tile" href="' + esc(target) + '" target="_blank" rel="noopener">' +
      '<span class="eco-head"><span class="eco-icon">' + svgIcon('flask') + '</span><h3>Automation Ecosystem</h3><span class="status-dot' + (online ? ' on' : '') + '" title="' + (online ? 'Online' : 'Offline') + '"></span></span>' +
      '<span class="eco-text">' + (online ? 'Command Center is online' : 'Start command center to perform Testing activities') + '</span></a>';
  }

  function openLinkEditor(link) {
    openActionModal({
      title: 'Edit link', confirmLabel: 'Save link',
      build: function (body) {
        body.innerHTML =
          '<label class="field"><span>Name</span><input type="text" id="lnName" maxlength="60" value="' + esc(link.name || '') + '" required></label>' +
          '<label class="field"><span>URL</span><input type="url" id="lnUrl" value="' + esc(link.url || '') + '" required></label>' +
          '<label class="field"><span>Description</span><input type="text" id="lnDesc" maxlength="140" value="' + esc(link.desc || '') + '"></label>' +
          '<div class="inline-form">' +
          '<label class="field"><span>Emoji</span><input type="text" id="lnEmoji" maxlength="4" value="' + esc(link.emoji || '') + '"></label>' +
          '<label class="field"><span>Kind</span><select id="lnKind"><option value="link"' + (link.kind !== 'ecosystem' ? ' selected' : '') + '>Link</option><option value="ecosystem"' + (link.kind === 'ecosystem' ? ' selected' : '') + '>Automation Ecosystem</option></select></label>' +
          '<label class="field"><span>Who can see it</span><select id="lnVisibility"><option value="all"' + (link.visibility !== 'admin' ? ' selected' : '') + '>Everyone signed in</option><option value="admin"' + (link.visibility === 'admin' ? ' selected' : '') + '>Admins only</option></select></label>' +
          '</div>';
      },
      onConfirm: function (body) {
        var name = body.querySelector('#lnName').value.trim();
        var url = body.querySelector('#lnUrl').value.trim();
        if (!name || !url) { setActionError('Name and URL are required.'); return false; }
        apiJSON('/api/links/' + encodeURIComponent(link.id), 'PUT', {
          name: name, url: url,
          desc: body.querySelector('#lnDesc').value,
          emoji: body.querySelector('#lnEmoji').value,
          kind: body.querySelector('#lnKind').value,
          visibility: body.querySelector('#lnVisibility') ? body.querySelector('#lnVisibility').value : 'all'
        }).then(function () { toast('Link updated'); loadPortal(); })
          .catch(function (e) { toast(e.message, true); });
      }
    });
  }

  function loadWifiCard() {
    var card = $('wifiCard');
    if (!card) return;
    if (!has('settings.manage')) { card.classList.add('hidden'); card.innerHTML = ''; return; }
    card.classList.remove('hidden');
    cachedGet('wifi|', '/api/settings/wifi', 30000).then(function (s) {
      if (!s.configured) {
        card.innerHTML = '<h3 style="margin-top:0">Home Wi-Fi</h3>' +
          '<p class="muted small">Share your Wi-Fi with a QR code guests can scan. Only admins see this card.</p>' +
          '<form id="wifiSetupForm"><div class="inline-form">' +
          '<label class="field"><span>SSID (network name)</span><input type="text" id="wifiSsid" required maxlength="32"></label>' +
          '<label class="field"><span>Password</span><input type="password" id="wifiPw"></label>' +
          '<label class="field"><span>Security</span><select id="wifiSec"><option value="WPA">WPA/WPA2</option><option value="WEP">WEP</option><option value="nopass">No password</option></select></label>' +
          '<button class="btn primary" type="submit">Save &amp; show QR</button></div></form>';
        $('wifiSetupForm').addEventListener('submit', function (e) {
          e.preventDefault();
          apiJSON('/api/settings/wifi', 'PUT', { ssid: $('wifiSsid').value, password: $('wifiPw').value, security: $('wifiSec').value })
            .then(function () { toast('Wi-Fi settings saved'); loadWifiCard(); })
            .catch(function (err) { toast(err.message, true); });
        });
        return;
      }
      card.innerHTML = '<h3 style="margin-top:0">Home Wi-Fi</h3><div class="wifi-body">' +
        '<img class="wifi-qr" src="/api/settings/wifi-qr.png?t=' + Date.now() + '" alt="QR code to join ' + esc(s.ssid) + '">' +
        '<div class="wifi-info"><strong>' + esc(s.ssid) + '</strong><span class="muted small">' + esc(s.security) + '</span>' +
        '<span id="wifiPwText" class="muted small">Password hidden</span>' +
        '<div class="row-actions"><button type="button" class="btn small-btn" id="wifiRevealBtn">Reveal password</button>' +
        '<button type="button" class="btn small-btn" id="wifiCopyBtn">Copy password</button>' +
        '<button type="button" class="btn small-btn" id="wifiEditBtn">Edit</button></div>' +
        '<span class="muted small">Point a phone camera at the code to join this Wi-Fi.</span></div></div>';
      var cachedPw = null, revealed = false;
      function fetchPw() {
        if (cachedPw !== null) return Promise.resolve(cachedPw);
        return api('/api/settings/wifi?reveal=1').then(function (r) { cachedPw = r.password || ''; return cachedPw; });
      }
      $('wifiRevealBtn').addEventListener('click', function () {
        if (revealed) {
          revealed = false;
          $('wifiPwText').textContent = 'Password hidden';
          this.textContent = 'Reveal password';
          return;
        }
        fetchPw().then(function (pw) {
          revealed = true;
          $('wifiPwText').textContent = 'Password: ' + (pw || '(none)');
          $('wifiRevealBtn').textContent = 'Hide password';
        }).catch(function (e) { toast(e.message, true); });
      });
      $('wifiCopyBtn').addEventListener('click', function () {
        fetchPw().then(function (pw) {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(pw).then(function () { toast('Wi-Fi password copied'); },
              function () { toast('Copy failed — use Reveal to read it.', true); });
          } else {
            openActionModal({
              title: 'Wi-Fi password', confirmLabel: 'Done',
              build: function (body) {
                body.innerHTML = '<label class="field"><span>Password (copy manually)</span><input type="text" id="actionInput" readonly value="' + esc(pw) + '"></label>';
                setTimeout(function () { var i = body.querySelector('#actionInput'); if (i) i.select(); }, 50);
              },
              onConfirm: function () {}
            });
          }
        }).catch(function (e) { toast(e.message, true); });
      });
      $('wifiEditBtn').addEventListener('click', function () {
        fetchPw().then(function (pw) {
          openActionModal({
            title: 'Edit Wi-Fi', confirmLabel: 'Save',
            build: function (body) {
              body.innerHTML =
                '<label class="field"><span>SSID (network name)</span><input type="text" id="ewSsid" maxlength="32" value="' + esc(s.ssid) + '" required></label>' +
                '<label class="field"><span>Password</span><input type="password" id="ewPw" value="' + esc(pw) + '"></label>' +
                '<label class="field"><span>Security</span><select id="ewSec"><option value="WPA"' + (s.security === 'WPA' ? ' selected' : '') + '>WPA/WPA2</option><option value="WEP"' + (s.security === 'WEP' ? ' selected' : '') + '>WEP</option><option value="nopass"' + (s.security === 'nopass' ? ' selected' : '') + '>No password</option></select></label>';
            },
            onConfirm: function (body) {
              apiJSON('/api/settings/wifi', 'PUT', {
                ssid: body.querySelector('#ewSsid').value,
                password: body.querySelector('#ewPw').value,
                security: body.querySelector('#ewSec').value
              }).then(function () { toast('Wi-Fi settings saved'); loadWifiCard(); })
                .catch(function (e) { toast(e.message, true); });
            }
          });
        }).catch(function (e) { toast(e.message, true); });
      });
    }).catch(function () { card.classList.add('hidden'); });
  }

  /* -------- upload FAB (p5f): replaces per-card + toolbar upload buttons -------- */
  var fabOpen = false;
  function updateFabVisibility() {
    var wrap = $('uploadFabWrap');
    if (!wrap) return;
    var show = has('files.upload') && (state.view === 'portal' || state.view === 'files');
    wrap.classList.toggle('hidden', !show);
    if (!show) closeFab();
  }
  function closeFab() {
    fabOpen = false;
    var menu = $('fabMenu'), wrap = $('uploadFabWrap'), btn = $('uploadFab');
    if (menu) menu.classList.add('hidden');
    if (wrap) wrap.classList.remove('open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  // Detached <input type=file> click() is unreliable in Android WebView /
  // Chrome (chooser never opens — "steps open, nothing happens" UAT bug).
  // Always attach hidden, click, then clean up on change or window refocus.
  function clickFileInput(input) {
    input.style.display = 'none';
    document.body.appendChild(input);
    var done = false;
    function cleanup() { if (!done) { done = true; if (input.parentNode) input.parentNode.removeChild(input); } }
    input.addEventListener('change', cleanup);
    window.addEventListener('focus', function onFocus() {
      window.removeEventListener('focus', onFocus);
      setTimeout(cleanup, 300);
    });
    input.click();
  }
  function pickFiles(dest, accept) {
    var input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    if (accept) input.accept = accept;
    input.addEventListener('change', function () {
      var files = Array.prototype.slice.call(input.files || []);
      if (!files.length) return;
      uploadFilesTo(dest, files, function () {
        if (state.view === 'files') loadFiles(state.path); else loadPortal();
      });
    });
    clickFileInput(input);
  }
  function renderFabMenu() {
    var opts = [];
    if (state.view === 'files') opts.push({ label: 'Upload here', icon: 'upload', dest: state.path, accept: '' });
    if (has('files.upload') && has('files.create_folder')) opts.push({ label: 'Folder', icon: 'folder', dest: state.view === 'files' ? state.path : 'photos', accept: '__folder__' });
    opts.push({ label: 'Photo', icon: 'image', dest: 'photos', accept: 'image/*' });
    opts.push({ label: 'Video', icon: 'video', dest: 'videos', accept: 'video/*' });
    opts.push({ label: 'Document', icon: 'doc', dest: 'docs', accept: '.pdf,.txt,.md,.csv,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip' });
    opts.push({ label: 'Shared file', icon: 'users', dest: 'shared', accept: '' });
    opts.push({ label: 'Personal file', icon: 'lock', dest: 'personal/' + state.me.username, accept: '' });
    $('fabMenu').innerHTML = opts.map(function (o) {
      return '<button type="button" class="btn fab-opt" role="menuitem" data-fab-dest="' + esc(o.dest) + '" data-fab-accept="' + esc(o.accept) + '">' + svgIcon(o.icon) + esc(o.label) + '</button>';
    }).join('');
    $('fabMenu').querySelectorAll('[data-fab-dest]').forEach(function (b) {
      b.addEventListener('click', function () {
        var dest = b.dataset.fabDest, accept = b.dataset.fabAccept;
        closeFab();
        if (accept === '__folder__') pickFolder(dest); else pickFiles(dest, accept);
      });
    });
  }
  $('uploadFab').addEventListener('click', function (ev) {
    ev.stopPropagation();
    if (fabOpen) { closeFab(); return; }
    renderFabMenu();
    fabOpen = true;
    $('fabMenu').classList.remove('hidden');
    $('uploadFabWrap').classList.add('open');
    $('uploadFab').setAttribute('aria-expanded', 'true');
    var first = $('fabMenu').querySelector('button');
    if (first) first.focus();
  });
  document.addEventListener('click', function (e) {
    if (fabOpen && !e.target.closest('#uploadFabWrap')) closeFab();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && fabOpen) { closeFab(); $('uploadFab').focus(); }
  });

  /* -------- broadcast notifications (p5f) -------- */
  function refreshBellAndBanner() {
    var wrap = $('bellWrap'), badge = $('bellBadge');
    if (!has('notifications.read')) {
      if (wrap) wrap.classList.add('hidden');
      var b0 = $('portalBanner'); if (b0) b0.classList.add('hidden');
      return;
    }
    if (wrap) wrap.classList.remove('hidden');
    api('/api/notifications').then(function (data) {
      var unread = data.unread || 0;
      var bellBtn = $('bellBtn');
      if (bellBtn) bellBtn.classList.toggle('has-unread', unread > 0);
      if (badge) {
        badge.textContent = unread > 99 ? '99+' : String(unread);
        badge.classList.toggle('hidden', unread === 0);
      }
      var banner = $('portalBanner');
      var top = (data.notifications || []).filter(function (n) { return !n.read && (n.level === 'warn' || n.level === 'alert'); })[0];
      if (banner && top) {
        banner.className = 'card portal-banner-' + top.level;
        banner.innerHTML = '<strong>' + esc(top.title) + '</strong> <span class="muted small">— ' + esc(top.body) + '</span> ' +
          '<button type="button" class="btn small-btn" data-banner-dismiss="' + esc(top.id) + '" style="margin-left:0.5rem">Dismiss</button>';
        banner.querySelector('[data-banner-dismiss]').addEventListener('click', function () {
          api('/api/notifications/' + encodeURIComponent(top.id) + '/read', { method: 'POST' })
            .then(function () { refreshBellAndBanner(); })
            .catch(function (e) { toast(e.message, true); });
        });
      } else if (banner) {
        banner.classList.add('hidden');
      }
    }).catch(function () { /* bell stays as-is on transient errors */ });
  }

  var NOTIF_PAGE_SIZE = 5; // UAT: notifications popup pagination, all platforms
  var lastNotifs = [];
  var detailNotifId = null;
  function notifPageCount() { return Math.max(1, Math.ceil(lastNotifs.length / NOTIF_PAGE_SIZE)); }
  function renderNotifList(notifs) {
    lastNotifs = notifs || [];
    var list = $('notifList');
    var pages = notifPageCount();
    if (state.notifPage > pages - 1) state.notifPage = pages - 1;
    if (state.notifPage < 0) state.notifPage = 0;
    var pager = $('notifPager');
    if (pager) {
      pager.hidden = lastNotifs.length <= NOTIF_PAGE_SIZE;
      $('notifPageInfo').textContent = 'Page ' + (state.notifPage + 1) + ' of ' + pages;
      $('notifPrevBtn').disabled = state.notifPage <= 0;
      $('notifNextBtn').disabled = state.notifPage >= pages - 1;
    }
    if (!lastNotifs.length) { list.innerHTML = '<p class="muted small">No notifications.</p>'; return; }
    var pageItems = lastNotifs.slice(state.notifPage * NOTIF_PAGE_SIZE, (state.notifPage + 1) * NOTIF_PAGE_SIZE);
    list.innerHTML = pageItems.map(function (n) {
      var bin = n.read ? '<button type="button" class="btn small-btn danger" data-notif-dismiss="' + esc(n.id) + '" aria-label="Clear notification" title="Clear (dustbin)">🗑</button>' : '';
      return '<div class="notif-item level-' + esc(n.level) + (n.read ? '' : ' unread') + '" data-notif-id="' + esc(n.id) + '" tabindex="0" role="button" aria-label="' + esc(n.title) + '">' +
        '<div class="notif-title">' + esc(n.title) + (n.read ? '' : ' <span class="muted small">(new)</span>') + ' ' + bin + '</div>' +
        '<div class="notif-body-clamp">' + esc(n.body || '') + '</div>' +
        '<div class="notif-meta">' + esc(n.level) + ' · from ' + esc(n.createdBy) + ' · ' + esc(fmtDate(n.createdAt)) + '</div></div>';
    }).join('');
    list.querySelectorAll('[data-notif-dismiss]').forEach(function (b) {
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        dismissNotifWithUndo(b.dataset.notifDismiss, list);
      });
    });
    list.querySelectorAll('[data-notif-id]').forEach(function (el) {
      function act() {
        var found = lastNotifs.filter(function (x) { return x.id === el.dataset.notifId; })[0];
        if (found) openNotifDetail(found);
      }
      el.addEventListener('click', act);
      el.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); act(); } });
    });
  }
  // UAT round 3: Delete = server-recorded soft delete (dismissedBy kept
  // in backend, gone from this user's UI everywhere). No Undo/restore UI.
  function dismissNotifWithUndo(id, list) {
    api('/api/notifications/' + encodeURIComponent(id) + '/dismiss', { method: 'POST' })
      .then(function () {
        toast('Notification deleted.');
        return api('/api/notifications');
      })
      .then(function (data) {
        renderNotifList(data.notifications || []);
        refreshBellAndBanner();
      })
      .catch(function (e) { toast(e.message, true); });
  }
  /* UAT: open any notification as a popup; opening marks it read, then the
     dustbin action (mobile icon ✕/🗑, desktop Delete/Cancel) can clear it. */
  function openNotifDetail(n) {
    detailNotifId = n.id;
    $('notifDetailTitle').textContent = n.title || '';
    $('notifDetailBody').innerHTML =
      '<p>' + esc(n.body || '') + '</p>' +
      '<p class="muted small">' + esc(n.level) + ' · from ' + esc(n.createdBy) + ' · ' + esc(fmtDate(n.createdAt)) + '</p>';
    openModal($('notifDetailBackdrop'), $('notifDetailClose'));
    if (!n.read) {
      api('/api/notifications/' + encodeURIComponent(n.id) + '/read', { method: 'POST' })
        .then(function () { return api('/api/notifications'); })
        .then(function (data) { renderNotifList(data.notifications || []); refreshBellAndBanner(); })
        .catch(function () {});
    }
  }
  $('notifDetailClose').addEventListener('click', function () { closeModal($('notifDetailBackdrop')); });
  $('notifDetailBackdrop').addEventListener('click', function (e) { if (e.target === this) closeModal(this); });
  $('notifDetailDelete').addEventListener('click', function () {
    if (!detailNotifId) return;
    var id = detailNotifId;
    closeModal($('notifDetailBackdrop'));
    dismissNotifWithUndo(id, $('notifList'));
  });
  $('notifPrevBtn').addEventListener('click', function () { if (state.notifPage > 0) { state.notifPage--; renderNotifList(lastNotifs); } });
  $('notifNextBtn').addEventListener('click', function () { if (state.notifPage < notifPageCount() - 1) { state.notifPage++; renderNotifList(lastNotifs); } });
  function openNotifPanel() {
    api('/api/notifications').then(function (data) {
      renderNotifList(data.notifications || []);
      openModal($('notifBackdrop'), $('notifMarkAll'));
      refreshBellAndBanner();
    }).catch(function (e) { toast(e.message, true); });
  }
  $('bellBtn').addEventListener('click', openNotifPanel);
  $('notifClose').addEventListener('click', function () { closeModal($('notifBackdrop')); });
  $('notifBackdrop').addEventListener('click', function (e) { if (e.target === this) closeModal(this); });
  $('notifMarkAll').addEventListener('click', function () {
    api('/api/notifications/read-all', { method: 'POST' })
      .then(function () { return api('/api/notifications'); })
      .then(function (data) { renderNotifList(data.notifications || []); refreshBellAndBanner(); })
      .catch(function (e) { toast(e.message, true); });
  });
  var notifClearBtn = $('notifClearRead');
  if (notifClearBtn) notifClearBtn.addEventListener('click', function () {
    api('/api/notifications/dismiss-read', { method: 'POST' })
      .then(function () { return api('/api/notifications'); })
      .then(function (data) { renderNotifList(data.notifications || []); refreshBellAndBanner(); toast('Read notifications cleared.'); })
      .catch(function (e) { toast(e.message, true); });
  });

  function loadAdminNotifs() {
    cachedGet('adminnotif|', '/api/admin/notifications', 30000).then(function (data) {
      var list = data.notifications || [];
      $('notifAdminList').innerHTML = list.length ? list.map(function (n) {
        return '<div class="notif-item"><div class="notif-title">' + esc(n.title) + '</div>' +
          '<div>' + esc(n.body || '') + '</div>' +
          '<div class="notif-meta">' + esc(n.level) + ' · to ' + esc(n.audience) + ' (' + (n.recipients || 0) + ' users, ' + (n.readCount || 0) + ' read) · by ' + esc(n.createdBy) + ' · ' + esc(fmtDate(n.createdAt)) + (n.expiresAt ? ' · expires ' + esc(fmtDate(n.expiresAt)) : '') + '</div>' +
          '<div class="row-actions" style="margin-top:0.4rem"><button type="button" class="btn small-btn danger" data-notif-delete="' + esc(n.id) + '">Delete</button></div></div>';
      }).join('') : '<p class="muted small">No broadcasts yet.</p>';
      $('notifAdminList').querySelectorAll('[data-notif-delete]').forEach(function (b) {
        b.addEventListener('click', function () {
          confirmAction('Delete broadcast?', 'It disappears from everyone\u2019s notification panel immediately.', 'Delete', true, function () {
            api('/api/admin/notifications/' + encodeURIComponent(b.dataset.notifDelete), { method: 'DELETE' })
              .then(function () { toast('Broadcast deleted'); loadAdminNotifs(); refreshBellAndBanner(); })
              .catch(function (e) { toast(e.message, true); });
          });
        });
      });
    }).catch(function (e) { toast(e.message, true); });
  }
  $('broadcastForm').addEventListener('submit', function (e) {
    e.preventDefault();
    apiJSON('/api/admin/notifications', 'POST', {
      title: $('ntTitle').value, body: $('ntBody').value,
      level: $('ntLevel').value, audience: $('ntAudience').value,
      expiresInHours: parseInt($('ntExpiry').value || '0', 10) || 0
    }).then(function (r) {
      toast('Broadcast sent to ' + (r.notification ? r.notification.recipients : 'users') + ' user(s)');
      e.target.reset();
      loadAdminNotifs();
      refreshBellAndBanner();
    }).catch(function (err) { toast(err.message, true); });
  });


  function fmtDuration(sec) {
    if (!isFinite(sec) || sec < 0) return '';
    sec = Math.round(sec);
    if (sec < 60) return '\u2248 ' + sec + 's';
    var m = Math.floor(sec/60), ss = sec%60;
    if (m < 60) return ss ? ('\u2248 ' + m + 'm ' + ss + 's') : ('\u2248 ' + m + 'm');
    var h = Math.floor(m/60); return '\u2248 ' + h + 'h ' + (m%60) + 'm';
  }
  function fmtRate(bps) {
    if (!bps || bps <= 0) return '';
    if (bps < 1024*1024) return Math.round(bps/1024) + ' KB/s';
    return (bps/(1024*1024)).toFixed(1) + ' MB/s';
  }
  function fmtUptime(sec) {
    sec = Math.max(0, Math.floor(sec||0));
    var d=Math.floor(sec/86400), h=Math.floor((sec%86400)/3600), m=Math.floor((sec%3600)/60);
    return (d?d+'d ':'')+(h?h+'h ':'')+m+'m';
  }
  function renderSystemStats(st) {
    var el = $('sysStatsList'); if(!el || !st) return;
    var rows = [];
    if (st.ramTotalBytes) rows.push(['RAM', fmtSize(st.ramUsedBytes)+' / '+fmtSize(st.ramTotalBytes)]);
    else rows.push(['RAM','Unavailable']);
    rows.push(['CPU', (st.cpuPercent!=null ? (Math.round(st.cpuPercent*10)/10)+'%' : '\u2014')]);
    rows.push(['Network', '\u2193 ' + (st.netRxMbps ? (Math.round(st.netRxMbps*10)/10)+' Mbps' : '0 Mbps') + ' \u00b7 \u2191 ' + (st.netTxMbps ? (Math.round(st.netTxMbps*10)/10)+' Mbps' : '0 Mbps')]);
    var bps = Math.max((st.netRxMbps||0),(st.netTxMbps||0))*1e6/8;
    if (bps>0) state.lastBandwidthBps = bps;
    if (st.uptimeSec!=null) rows.push(['Uptime', fmtUptime(st.uptimeSec)]);
    rows.push(['Version', st.version||'\u2014']);
    el.innerHTML = rows.map(function(r){ return '<div class="sys-row"><span>'+esc(r[0])+'</span><strong>'+esc(r[1])+'</strong></div>'; }).join('');
  }
  function renderAuditLog(entries) {
    var card=$('sysLogCard'), el=$('sysLogList'); if(!card||!el) return;
    if(!has('audit.view')) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    if(entries) state.auditEntries = entries;
    var all = state.auditEntries || [];
    var perPage = 5;
    var pages = Math.max(1, Math.ceil(all.length/perPage));
    if(state.auditPage > pages-1) state.auditPage = pages-1;
    if(state.auditPage < 0) state.auditPage = 0;
    var start = state.auditPage*perPage;
    var pageItems = all.slice(start, start+perPage);
    if(!pageItems.length){ el.innerHTML='<p class="muted small">No activity yet.</p>'; }
    else {
      el.innerHTML = pageItems.map(function(e){
        return '<div class="sys-log-row"><span class="muted small">'+esc(fmtDate(e.ts))+'</span><strong>'+esc(e.action)+'</strong><span>'+esc(e.actor)+' \u00b7 '+esc(e.target||'')+(e.detail?' \u00b7 '+esc(e.detail):'')+'</span></div>';
      }).join('');
    }
    var pager = $('sysLogPager');
    if(pager){ pager.hidden = all.length <= perPage; }
    var lbl = $('sysLogPageLabel'); if(lbl) lbl.textContent = all.length ? ('Page '+(state.auditPage+1)+' of '+pages) : '';
    var prev = $('sysLogPrev'), next = $('sysLogNext');
    if(prev) prev.disabled = state.auditPage <= 0;
    if(next) next.disabled = state.auditPage >= pages-1;
  }
  function loadAuditLogRecent(force){
    if(!has('audit.view')) return;
    (force ? api('/api/admin/audit') : cachedGet('auditrecent|', '/api/admin/audit', 15000)).then(function(d){ renderAuditLog(d.entries||[]); }).catch(function(){});
  }

  document.addEventListener('click', function(ev){
    if(ev.target && ev.target.id==='sysLogPrev'){ state.auditPage=Math.max(0,state.auditPage-1); renderAuditLog(); }
    if(ev.target && ev.target.id==='sysLogNext'){ state.auditPage++; renderAuditLog(); }
  });
  function applySysVisibility(){
    var sec = $('sysSection'); if(!sec) return;
    var isAdmin = has('settings.manage');
    var show = has('files.browse') && (isAdmin || state.sysVisibleToAll);
    sec.classList.toggle('hidden', !show);
    var wrap = $('sysVisWrap'), tog = $('sysVisToggle');
    if(wrap){ wrap.hidden = !isAdmin; }
    if(tog){ tog.checked = !!state.sysVisibleToAll; }
  }

  document.addEventListener('change', function(ev){
    if(!ev.target || ev.target.id!=='sysVisToggle') return;
    var v = ev.target.checked;
    apiJSON('/api/settings/sys-visibility','PUT',{visibleToAll:v}).then(function(d){
      state.sysVisibleToAll = !!d.visibleToAll;
      toast(v ? 'Server card visible to everyone' : 'Server card is admin-only again');
      applySysVisibility();
    }).catch(function(e){ ev.target.checked = !v; toast(e.message,true); });
  });
  function startSystemPolling(){
    if(state.sysPollStarted) return; state.sysPollStarted=true;
    setInterval(function(){
      if(document.hidden) return;
      if(state.view!=='portal') return;
      api('/api/status').then(function(st){ renderSystemStats(Object.assign({}, st.stats||{known:false}, {version:st.version})); }).catch(function(){});
      loadAuditLogRecent(true);
    },5000);
  }

  function loadPortal() {
    var canBrowse = has('files.browse');
    ['storageCard', 'browseWrap', 'shelvesCol'].forEach(function (id) {
      var el = $(id);
      if (el) el.classList.toggle('hidden', !canBrowse);
    });
    cachedGet('status|', '/api/status', 30000).then(function (st) {
      var hr = new Date().getHours();
      var greetWord = hr < 12 ? 'Good morning' : (hr < 18 ? 'Good afternoon' : 'Good evening');
      $('greeting').innerHTML = greetWord + ', ' + esc(state.me.username) + '.<span class="sparkle" aria-hidden="true">' + svgIcon('sparkle') + '</span>';
      if (st.disk && st.disk.known) {
        var pct = st.disk.percent;
        $('diskBar').style.width = pct + '%';
        $('diskBarWrap').classList.toggle('warn', pct >= 85);
        $('diskText').textContent = fmtSize(st.disk.usedBytes) + ' used of ' + fmtSize(st.disk.totalBytes) +
          ' (' + pct + '%) · ' + fmtSize(st.disk.freeBytes) + ' free' + (pct >= 85 ? ' — space is running low!' : '');
      } else {
        $('diskText').textContent = 'Disk usage unavailable.';
      }
      state.sysVisibleToAll = !!st.sysVisibleToAll;
      applySysVisibility();
      renderSystemStats(Object.assign({}, st.stats||{known:false}, {version:st.version}));
      loadAuditLogRecent();
      startSystemPolling();
      renderLinks(st.ecosystem);
      loadWifiCard();
      refreshBellAndBanner();
      checkWebAppUpdate(false);
    }).catch(function () {});

    cachedGet('pinned|', '/api/files/pinned', 30000).then(function (data) {
      state.favSet = new Set((data.entries || []).map(function (e) { return e.path; }));
      renderShelf($('favShelf'), data.entries || [], 'Nothing pinned yet — pin photos from Files.');
      renderShelf($('recentShelf'), data.recent || [], 'Nothing viewed yet.');
    }).catch(function () {});

    var areas = [
      { name: 'photos', label: 'Photos', icon: 'image', cls: 'ic-photo', desc: 'Family photos' },
      { name: 'videos', label: 'Videos', icon: 'video', cls: 'ic-video', desc: 'Family videos' },
      { name: 'docs', label: 'Documents', icon: 'doc', cls: 'ic-doc', desc: 'Documents & PDFs' },
      { name: 'shared', label: 'Shared', icon: 'users', cls: 'ic-shared', desc: 'Shared with everyone' },
      { name: 'personal/' + state.me.username, label: 'My Personal', icon: 'lock', cls: 'ic-lock', desc: 'Only you (and admins)', lock: true }
    ];
    if (!state._areasRendered) { state._areasRendered = true;
    $('areaGrid').innerHTML = areas.map(function (a) {
      return '<div class="card tile area-card" tabindex="0" role="button" aria-label="Open ' + esc(a.label) + '" data-area="' + esc(a.name) + '">' +
        '<span class="area-icon ' + a.cls + '">' + svgIcon(a.icon) + '</span><h3>' + esc(a.label) + '</h3><p>' + esc(a.desc) + '</p></div>';
    }).join('');
    $('areaGrid').querySelectorAll('[data-area]').forEach(function (b) {
      b.addEventListener('click', function () { state.path = b.dataset.area; var fs = $('fileSearch'); if (fs) fs.value = ''; showView('files'); });
      b.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); b.click(); }
      });
    });
    } // end render-once areaGrid
    if (!state._prefetchedRoot) {
      state._prefetchedRoot = true;
      var runPre = function () { cachedGet(filesCacheKey('', '', 0), '/api/files?path=' + encodeURIComponent('') + '&limit=' + FILES_PAGE_SIZE + '&offset=0', 60000).catch(function () {}); };
      if (window.requestIdleCallback) requestIdleCallback(runPre, { timeout: 4000 }); else setTimeout(runPre, 800);
    }
    // (Quick upload now lives on the floating + button — see FAB below.)
  }

  function renderShelf(el, entries, emptyMsg) {
    if (!entries.length) { el.innerHTML = '<p class="muted small">' + esc(emptyMsg) + '</p>'; return; }
    el.innerHTML = entries.map(function (e) {
      entryModTimes[e.path] = e.modTime;
      var media = isImage(e.name)
        ? '<img src="' + esc(thumbUrl(e.path, 'thumb', e.modTime)) + '" alt="" loading="lazy" decoding="async">'
        : '<span class="shelf-fallback">' + iconFor(e.name) + '</span>';
      return '<button type="button" class="shelf-item" data-path="' + esc(e.path) + '" data-name="' + esc(e.name) + '">' + media +
        '<div class="sname">' + esc(e.name) + '</div></button>';
    }).join('');
    el.querySelectorAll('.shelf-item').forEach(function (item) {
      item.addEventListener('click', function () { preview(item.dataset.path, item.dataset.name); });
    });
  }

  function loadWifiShareTile() {
    if (!has('notifications.read')) return;
    cachedGet('wifi|', '/api/settings/wifi', 30000).then(function (s) {
      if (!s.configured) return;
      var grid = $('linkGrid');
      if (!grid || grid.querySelector('[data-wifi-share]')) return;
      grid.insertAdjacentHTML('beforeend',
        '<button type="button" class="card tile link-tile" data-wifi-share id="wifiShareTile">' +
        '<span class="area-icon">' + svgIcon('wifi') + '</span>' +
        '<span><h3>Share Wi-Fi</h3><p>Tap to show the QR code for &ldquo;' + esc(s.ssid) + '&rdquo;</p></span></button>');
      var tile = grid.querySelector('[data-wifi-share]');
      if (tile) tile.addEventListener('click', function () {
        $('wifiQrTitle').textContent = 'Join Wi-Fi — ' + s.ssid;
        $('wifiQrBody').innerHTML =
          '<img class="wifi-qr" style="width:240px;height:240px" src="/api/settings/wifi-qr.png?t=' + Date.now() + '" alt="QR code to join ' + esc(s.ssid) + '">' +
          '<p class="muted small">Point a phone camera at the code to join &ldquo;' + esc(s.ssid) + '&rdquo;.</p>';
        openModal($('wifiQrBackdrop'), $('wifiQrClose'));
      });
    }).catch(function () { /* share tile is progressive enhancement */ });
  }

  function renderLinks(eco) {
    cachedGet('links|', '/api/links', 30000).then(function (data) {
      var links = data.links || [];
      var ecoLink = null, others = [];
      links.forEach(function (l) { if (l.kind === 'ecosystem' && !ecoLink) ecoLink = l; else others.push(l); });
      others = others.filter(function (l) { return !(l.visibility === 'admin' && !has('settings.manage')); });
      var ecoHidden = ecoLink && ecoLink.visibility === 'admin' && !has('settings.manage');
      $('ecoArea').innerHTML = ecoHidden ? ''
        : ecoLink
        ? '<div class="eco-wrap">' + ecoTileHTML(ecoLink, eco) +
          (has('links.manage') ? '<button type="button" class="btn small-btn eco-edit-btn" data-edit-eco aria-label="Edit Automation Ecosystem tile">Edit</button>' : '') + '</div>'
        : '<div class="card"><p class="muted small">No Automation Ecosystem tile configured yet.</p></div>';
      var ecoEditBtn = $('ecoArea').querySelector('[data-edit-eco]');
      if (ecoEditBtn && ecoLink) ecoEditBtn.addEventListener('click', function () { openLinkEditor(ecoLink); });
      $('linkGrid').innerHTML = others.map(function (l) {
        var iconHtml = l.emoji ? esc(l.emoji) : svgIcon('link', 'ic-photo');
        return '<div class="card tile link-tile">' +
          '<a class="link-main" href="' + esc(l.url) + '" target="_blank" rel="noopener">' +
          '<span class="area-icon">' + iconHtml + '</span>' +
          '<span><h3>' + esc(l.name) + '</h3><p>' + esc(l.desc || '') + '</p></span></a>' +
          (has('links.manage') ? '<button type="button" class="btn small-btn" data-edit-link="' + esc(l.id) + '">Edit</button><button type="button" class="btn small-btn danger delete-link-chip" data-delete-link="' + esc(l.id) + '">Delete</button>' : '') +
          '</div>';
      }).join('') || '<p class="muted small">No links yet.</p>';
      $('linkGrid').querySelectorAll('[data-edit-link]').forEach(function (b) {
        b.addEventListener('click', function () {
          var found = others.filter(function (x) { return x.id === b.dataset.editLink; })[0];
          if (found) openLinkEditor(found);
        });
      });
      $('linkGrid').querySelectorAll('[data-delete-link]').forEach(function (b) {
        b.addEventListener('click', function () {
          confirmAction('Delete link?', 'This removes the tile from the portal for everyone.', 'Delete', true, function () {
            api('/api/links/' + encodeURIComponent(b.dataset.deleteLink), { method: 'DELETE' })
              .then(function () { toast('Link deleted'); loadPortal(); })
              .catch(function (e) { toast(e.message, true); });
          });
        });
      });
      $('linkForm').classList.toggle('hidden', !has('links.manage'));
      loadWifiShareTile();
    }).catch(function () {});
  }

  $('linkForm').addEventListener('submit', function (e) {
    e.preventDefault();
    apiJSON('/api/links', 'POST', {
      name: $('linkName').value, url: $('linkUrl').value, desc: $('linkDesc').value,
      emoji: $('linkEmoji').value, kind: $('linkKind').value
    }).then(function () {
      toast('Link added');
      e.target.reset(); $('linkEmoji').value = '🔗';
      loadPortal();
    }).catch(function (err) { toast(err.message, true); });
  });

  /* ---------------- files ---------------- */
  function renderCrumbs(p) {
    var parts = p ? p.split('/') : [];
    var html = '<button type="button" data-crumb="">' + svgIcon('home2') + 'Home</button>';
    var acc = '';
    parts.forEach(function (seg, i) {
      acc = acc ? acc + '/' + seg : seg;
      html += '<span class="sep">/</span><button type="button" data-crumb="' + esc(acc) + '">' + esc(seg) + '</button>';
    });
    $('crumbs').innerHTML = html;
    $('crumbs').querySelectorAll('[data-crumb]').forEach(function (b) {
      b.addEventListener('click', function () { state.path = b.dataset.crumb; $('fileSearch').value = ''; loadFiles(state.path, true); });
    });
    var lastSeg = parts.length ? parts[parts.length - 1] : '';
    $('filesTitle').textContent = lastSeg ? (lastSeg.charAt(0).toUpperCase() + lastSeg.slice(1)) : 'Files';
  }

  function filesCacheKey(path, q, page) { return 'files|' + path + '|' + q + '|' + (q ? '' : page); }
  function prefetchFilesPage(path, page) {
    var url = '/api/files?path=' + encodeURIComponent(path) + '&limit=' + FILES_PAGE_SIZE + '&offset=' + (page * FILES_PAGE_SIZE);
    var run = function () { cachedGet(filesCacheKey(path, '', page), url, 60000).catch(function () {}); };
    if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 3000 }); else setTimeout(run, 600);
  }
  function renderFilesSkeleton() {
    var grid = $('fileGrid');
    if (!grid) return;
    state._filesSig = '';
    $('filesEmpty').hidden = true;
    var html = '';
    for (var i = 0; i < 6; i++) {
      html += '<div class="card file-card skel" aria-hidden="true"><div class="thumb skel-block"></div><div class="fname skel-block skel-line"></div><div class="fmeta skel-block skel-line short"></div></div>';
    }
    grid.innerHTML = html;
  }

  function loadFiles(p, push, keepPage, force) {
    var __lfSeq = (state._lfSeq = (state._lfSeq || 0) + 1);
    var prevPath = state.path;
    state.path = p || '';
    if (!keepPage) state.filesPage = 0;
    if (push && state.view === 'files') pushNavState();
    state.selected.clear();
    renderCrumbs(state.path);
    var q = $('fileSearch').value.trim();
    var serverPaged = !q;
    var url = '/api/files?path=' + encodeURIComponent(state.path) + (q ? '&q=' + encodeURIComponent(q) : ('&limit=' + FILES_PAGE_SIZE + '&offset=' + ((state.filesPage || 0) * FILES_PAGE_SIZE)));
    var __cacheKey = filesCacheKey(state.path, q, state.filesPage || 0);
    var __hit = getCache[__cacheKey];
    var __fresh = !force && __hit && (Date.now() - __hit.at) < 60000;
    if (!__fresh && (prevPath !== state.path || !(state.entries && state.entries.length))) renderFilesSkeleton();
    var __promise = cachedGet(__cacheKey, url, 60000, force);
    __promise.then(function (data) {
      if (__lfSeq !== state._lfSeq) return; // stale response (rapid paging) — a newer loadFiles already superseded this one
      state.entries = data.entries || [];
      state.filesServerPaged = serverPaged;
      state.filesTotal = (typeof data.total === 'number') ? data.total : state.entries.length;
      if (q) $('filesTitle').textContent += ' — ' + state.entries.length + ' result(s)';
      renderFiles();
      if (serverPaged && state.filesTotal > (((state.filesPage || 0) + 1) * FILES_PAGE_SIZE)) prefetchFilesPage(state.path, (state.filesPage || 0) + 1);
    }).catch(function (e) {
      var grid = $('fileGrid');
      if (grid && grid.querySelector('.skel')) { grid.innerHTML = ''; $('filesEmpty').hidden = !(state.entries && state.entries.length); }
      toast(e.message, true);
    });
  }

  /* Portal dropdown (UAT iPhone clipping): the card menu moves to body
     level and is fixed-positioned from the button rect, so card
     overflow clipping can never trap it. Item clicks are re-dispatched
     into the owning card so the delegated grid handlers keep working. */
  var portalMenuState = null; // {menu, card, parent, next}
  function positionPortalMenu(menu, btn) {
    var r = btn.getBoundingClientRect();
    var mw = menu.offsetWidth || 200, mh = menu.offsetHeight || 160;
    var x = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8));
    var y = r.top - mh - 6;
    if (y < 8) y = r.bottom + 6;
    y = Math.max(8, Math.min(y, window.innerHeight - mh - 8));
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
  }
  var portalOpenedAt = 0;
  function openMenuPortal(card, menu, btn) {
    portalMenuState = { menu: menu, card: card, parent: menu.parentNode, next: menu.nextSibling };
    portalOpenedAt = Date.now();
    document.body.appendChild(menu);
    menu.classList.add('card-menu-portal');
    menu.hidden = false;
    positionPortalMenu(menu, btn);
  }
  function restoreMenuPortal() {
    if (!portalMenuState) return;
    var st = portalMenuState;
    portalMenuState = null;
    st.menu.classList.remove('card-menu-portal');
    st.menu.style.left = st.menu.style.top = '';
    st.menu.hidden = true;
    if (st.next && st.next.parentNode === st.parent) st.parent.insertBefore(st.menu, st.next);
    else if (st.parent) st.parent.appendChild(st.menu);
  }
  document.addEventListener('click', function (ev) {
    if (!portalMenuState) return;
    var item = ev.target.closest ? ev.target.closest('.card-menu-portal button, .card-menu-portal a') : null;
    if (!item) return;
    ev.stopPropagation();
    ev.preventDefault();
    var items = portalMenuState.menu.querySelectorAll('button, a');
    var idx = Array.prototype.indexOf.call(items, item);
    var card = portalMenuState.card;
    restoreMenuPortal();
    card.classList.remove('menu-open');
    var btn = card.querySelector('[data-menu-btn]');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    setTimeout(function () {
      var back = card.querySelectorAll('.card-menu button, .card-menu a');
      if (back[idx]) back[idx].click();
    }, 0);
  }, true);
  window.addEventListener('scroll', function () {
    if (portalMenuState && Date.now() - portalOpenedAt > 300) closeFileMenus(); // ignore focus-induced scroll
  }, true);
  window.addEventListener('resize', function () { if (portalMenuState) closeFileMenus(); });

  function closeFileMenus() {
    restoreMenuPortal();
    document.querySelectorAll('.file-card.menu-open').forEach(function (card) {
      card.classList.remove('menu-open');
      var menu = card.querySelector('.card-menu');
      if (menu) menu.hidden = true;
      var btn = card.querySelector('[data-menu-btn]');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
  }
  document.addEventListener('click', function (e) {
    if (!e.target.closest('.file-card')) closeFileMenus();
    else if (e.target.closest('.card-menu button, .card-menu a')) closeFileMenus();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeFileMenus();
  });

  function entryTopLevel(p) {
    return p === '' || p.indexOf('/') < 0 || /^personal\/[^/]+$/.test(p);
  }
  function selectableEntries() {
    return filesPageEntries().filter(function (e) {
      if (entryTopLevel(e.path)) return false;
      return has('files.move') || has('files.delete') || has('files.download');
    });
  }
  function updateFileBulkBar() {
    var bar = $('fileBulkBar');
    if (!bar) return;
    var paths = selectableEntries().map(function (e) { return e.path; });
    var n = 0;
    state.selected.forEach(function (p) { if (paths.indexOf(p) >= 0) n++; });
    $('fileSelectedCount').textContent = n ? (n + ' selected') : '';
    $('fileSelectAll').checked = paths.length > 0 && n === paths.length;
    $('fileSelectAll').indeterminate = n > 0 && n < paths.length;
    $('fileMoveAllBtn').hidden = !has('files.move');
    $('fileDeleteAllBtn').hidden = !has('files.delete');
    $('fileDownloadBtn').hidden = !has('files.download');
    $('fileMoveAllBtn').disabled = !n;
    $('fileDeleteAllBtn').disabled = !n;
    $('fileDownloadBtn').disabled = !n;
    bar.classList.toggle('hidden', !(has('files.move') || has('files.delete') || has('files.download')) || !state.entries.length);
  }

  var FILES_PAGE_SIZE = 15;
  function filesPageEntries() {
    if (state.filesServerPaged) return state.entries || [];
    var all = state.entries || [];
    var pages = Math.max(1, Math.ceil(all.length / FILES_PAGE_SIZE));
    if (state.filesPage == null) state.filesPage = 0;
    if (state.filesPage > pages - 1) state.filesPage = pages - 1;
    if (state.filesPage < 0) state.filesPage = 0;
    return all.slice(state.filesPage * FILES_PAGE_SIZE, state.filesPage * FILES_PAGE_SIZE + FILES_PAGE_SIZE);
  }

  if (state.viewMode == null) {
    try { state.viewMode = localStorage.getItem('hs-files-view') === 'list' ? 'list' : 'tile'; } catch (e) { state.viewMode = 'tile'; }
  }
  function updateViewToggleBtn() {
    var b = $('viewToggleBtn');
    if (!b) return;
    b.innerHTML = svgIcon(state.viewMode === 'tile' ? 'list' : 'grid');
    b.setAttribute('aria-pressed', state.viewMode === 'list' ? 'true' : 'false');
    b.title = state.viewMode === 'tile' ? 'List view' : 'Tiled view';
  }
  document.addEventListener('click', function (e) {
    if (e.target && e.target.closest && e.target.closest('#viewToggleBtn')) {
      state.viewMode = state.viewMode === 'tile' ? 'list' : 'tile';
      try { localStorage.setItem('hs-files-view', state.viewMode); } catch (err) {}
      updateViewToggleBtn();
      renderFiles();
    }
  });
  function updateFilesPager() {
    var bar = $('filesPager');
    if (!bar) return;
    var total = (typeof state.filesTotal === 'number') ? state.filesTotal : (state.entries || []).length;
    var pages = Math.max(1, Math.ceil(total / FILES_PAGE_SIZE));
    if ((state.filesPage || 0) > pages - 1) state.filesPage = pages - 1;
    bar.hidden = total <= FILES_PAGE_SIZE;
    var lbl = $('filesPageLabel');
    if (lbl) lbl.innerHTML = total ? ('Page ' + ((state.filesPage || 0) + 1) + ' of ' + pages + '<span class="pager-sub">' + total + ' items</span>') : '';
    var pv = $('filesPagePrevBtn'), nx = $('filesPageNextBtn');
    if (pv) pv.disabled = (state.filesPage || 0) <= 0;
    if (nx) nx.disabled = (state.filesPage || 0) >= pages - 1;
  }
  function renderFiles() {
    var grid = $('fileGrid');
    grid.classList.toggle('list-view', state.viewMode === 'list');
    updateViewToggleBtn();
    $('filesEmpty').hidden = state.entries.length > 0;
    updateFilesPager();
    var pageEntries = filesPageEntries();
    // Render-signature skip: revisiting the same folder/page with the same
    // data (common with the listing cache) keeps the live DOM — no innerHTML
    // rebuild, no image re-decode, no listener churn.
    var sig = state.viewMode + '|' + state.path + '|' + (state.filesPage || 0) + '|' + $('fileSearch').value.trim() + '|' +
      pageEntries.map(function (e) { return e.path + ':' + e.size + ':' + e.modTime + ':' + (state.favSet.has(e.path) ? 1 : 0); }).join(',') +
      '|sel:' + Array.from(state.selected).sort().join(',');
    if (state._filesSig !== sig || !grid.children.length) {
      state._filesSig = sig;
      grid.innerHTML = pageEntries.map(function (e, idx) {
        entryModTimes[e.path] = e.modTime;
        var extLc = (e.name.split('.').pop() || '').toLowerCase();
        var kind = kindFor(e.name);
        var thumb;
        if (e.type === 'dir') {
          var fi = folderIconFor(e);
          thumb = '<button type="button" class="thumb" data-open="' + esc(e.path) + '">' + svgIcon(fi.icon, fi.cls) + '</button>';
        } else if (isImage(e.name)) {
          thumb = '<button type="button" class="thumb" data-preview="' + esc(e.path) + '" data-name="' + esc(e.name) + '"><img src="' + esc(thumbUrl(e.path, 'thumb', e.modTime)) + '" alt="" loading="lazy" decoding="async"' + (idx < 4 ? ' fetchpriority="high"' : '') + '></button>';
        } else if (isVideo(e.name)) {
          thumb = '<button type="button" class="thumb" data-preview="' + esc(e.path) + '" data-name="' + esc(e.name) + '"><span class="play-badge"></span><span class="type-badge">' + svgIcon('video') + '</span></button>';
        } else if (extLc === 'pdf' || ['txt', 'md', 'json', 'log', 'csv'].indexOf(extLc) >= 0) {
          thumb = '<button type="button" class="thumb doc-thumb" data-preview="' + esc(e.path) + '" data-name="' + esc(e.name) + '">' + iconFor(e.name) + '<span class="type-badge">' + svgIcon(kind.icon) + '</span></button>';
        } else {
          thumb = '<button type="button" class="thumb" data-preview="' + esc(e.path) + '" data-name="' + esc(e.name) + '">' + iconFor(e.name) + '<span class="type-badge">' + svgIcon(kind.icon) + '</span></button>';
        }
        var topLevel = e.path === '' || e.path.indexOf('/') < 0 || /^personal\/[^/]+$/.test(e.path);
        var menuItems = '';
        if (e.type === 'dir') {
          menuItems += '<button type="button" data-open="' + esc(e.path) + '">' + svgIcon('folder') + 'Open</button>';
        } else {
          if (has('files.download')) menuItems += '<button type="button" data-preview="' + esc(e.path) + '" data-name="' + esc(e.name) + '">' + svgIcon('eye') + 'Preview</button>';
          if (has('files.download')) menuItems += '<a href="' + esc(contentUrl(e.path)) + '" download>' + svgIcon('download') + 'Download</a>';
          if (has('files.pin')) menuItems += '<button type="button" data-pin="' + esc(e.path) + '">' + svgIcon('pin') + (state.favSet.has(e.path) ? 'Unpin' : 'Pin') + '</button>';
        }
        if (has('files.rename') && !topLevel) menuItems += '<button type="button" data-rename="' + esc(e.path) + '" data-name="' + esc(e.name) + '">' + svgIcon('edit') + 'Rename</button>';
        if (has('files.move') && !topLevel) menuItems += '<button type="button" data-move="' + esc(e.path) + '">' + svgIcon('move') + 'Move</button>';
        if (has('files.delete') && !topLevel) menuItems += '<button type="button" class="menu-danger" data-delete="' + esc(e.path) + '">' + svgIcon('trash') + 'Delete</button>';
        var menuBtn = menuItems ? '<button type="button" class="btn small-btn card-menu-btn" data-menu-btn aria-haspopup="menu" aria-expanded="false" aria-label="More actions for ' + esc(e.name) + '">' + svgIcon('more') + '</button>' : '';
        var menuHtml = menuItems ? '<div class="card-menu" role="menu" hidden>' + menuItems + '</div>' : '';
        var canSelect = !topLevel && (has('files.move') || has('files.delete') || has('files.download'));
        var selectHtml = canSelect ? '<label class="file-select"><input type="checkbox" data-select="' + esc(e.path) + '"' + (state.selected.has(e.path) ? ' checked' : '') + ' aria-label="Select ' + esc(e.name) + '"></label>' : '';
        return '<div class="card file-card' + (state.selected.has(e.path) ? ' selected' : '') + '" data-card-path="' + esc(e.path) + '" data-card-name="' + esc(e.name) + '" data-card-type="' + esc(e.type) + '">' + selectHtml + thumb + menuHtml +
          '<div class="fname">' + esc(e.name) + '</div>' +
          '<div class="file-card-foot"><div class="fmeta">' + (e.type === 'dir' ? 'Folder' : fmtSize(e.size)) + ' \u00b7 ' + esc(fmtDate(e.modTime)) + '</div>' + menuBtn + '</div></div>';
      }).join('');
    }
    updateFileBulkBar();

    $('newFolderBtn').classList.toggle('hidden', !has('files.create_folder'));
    var ufb = $('uploadFolderBtn');
    if (ufb) ufb.classList.toggle('hidden', !(has('files.upload') && has('files.create_folder')));
  }

  /* Delegated file-grid events, bound once (renderFiles attaches no
     per-card listeners anymore; the render-signature skip keeps the
     DOM alive across cached revisits). */
  (function () {
    var grid = $('fileGrid');
    if (!grid) return;
    grid.addEventListener('click', function (ev) {
      var menuBtn = ev.target.closest('[data-menu-btn]');
      if (menuBtn) {
        ev.stopPropagation();
        var card = menuBtn.closest('.file-card');
        var menu = card ? card.querySelector('.card-menu') : null;
        if (!card || !menu) return;
        var willOpen = menu.hidden;
        closeFileMenus();
        if (willOpen) {
          openMenuPortal(card, menu, menuBtn);
          card.classList.add('menu-open');
          menuBtn.setAttribute('aria-expanded', 'true');
          var firstItem = menu.querySelector('button, a');
          if (firstItem) firstItem.focus();
        }
        return;
      }
      var openEl = ev.target.closest('[data-open]');
      if (openEl) { $('fileSearch').value = ''; loadFiles(openEl.dataset.open, true); return; }
      var prevEl = ev.target.closest('[data-preview]');
      if (prevEl) { preview(prevEl.dataset.preview, prevEl.dataset.name); return; }
      var pinEl = ev.target.closest('[data-pin]');
      if (pinEl) {
        var pp = pinEl.dataset.pin, pinned = !state.favSet.has(pp);
        apiJSON('/api/files/pin', 'POST', { path: pp, pinned: pinned }).then(function () {
          toast(pinned ? 'Pinned to favorites' : 'Removed from favorites');
          if (pinned) state.favSet.add(pp); else state.favSet.delete(pp);
          renderFiles();
        }).catch(function (e) { toast(e.message, true); });
        return;
      }
      var renEl = ev.target.closest('[data-rename]');
      if (renEl) {
        openActionModal({
          title: 'Rename', confirmLabel: 'Rename',
          build: function (body) {
            body.innerHTML = '<label class="field"><span>New name</span><input type="text" id="actionInput" value="' + esc(renEl.dataset.name) + '" required></label>';
          },
          onConfirm: function (body) {
            var nn = body.querySelector('#actionInput').value.trim();
            if (!nn || nn === renEl.dataset.name) { setActionError('Enter a different name.'); return false; }
            apiJSON('/api/files/rename', 'POST', { path: renEl.dataset.rename, newName: nn })
              .then(function () { toast('Renamed'); loadFiles(state.path); })
              .catch(function (e) { toast(e.message, true); });
          }
        });
        return;
      }
      var mvEl = ev.target.closest('[data-move]');
      if (mvEl) { openMovePicker(mvEl.dataset.move); return; }
      var delEl = ev.target.closest('[data-delete]');
      if (delEl) {
        var target = delEl.dataset.delete;
        confirmAction('Move to trash?', 'You can restore it from Trash.', 'Move to trash', false, function () {
          apiJSON('/api/files/trash', 'POST', { paths: [target] })
            .then(function () { toast('Moved to trash'); loadFiles(state.path); })
            .catch(function (e) { toast(e.message, true); });
        });
        return;
      }
      var cardEl = ev.target.closest('.file-card');
      if (cardEl && !ev.target.closest('button, a, input, label, .card-menu, .file-select')) {
        var cp = cardEl.dataset.cardPath;
        if (!cp && cp !== '') return;
        if (cardEl.dataset.cardType === 'dir') { $('fileSearch').value = ''; loadFiles(cp, true); }
        else preview(cp, cardEl.dataset.cardName);
      }
    });
    grid.addEventListener('change', function (ev) {
      var cb = ev.target.closest('[data-select]');
      if (!cb) return;
      if (cb.checked) state.selected.add(cb.dataset.select); else state.selected.delete(cb.dataset.select);
      var card = cb.closest('.file-card');
      if (card) card.classList.toggle('selected', cb.checked);
      updateFileBulkBar();
    });
    grid.addEventListener('keydown', function (ev) {
      var menuEl = ev.target.closest('.card-menu');
      if (!menuEl) return;
      var card = menuEl.closest('.file-card');
      var btn = card ? card.querySelector('[data-menu-btn]') : null;
      var items = Array.prototype.slice.call(menuEl.querySelectorAll('button, a'));
      var idx = items.indexOf(document.activeElement);
      if (ev.key === 'Escape') {
        closeFileMenus();
        if (btn) btn.focus();
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        var next = ev.key === 'ArrowDown' ? Math.min(items.length - 1, idx + 1) : Math.max(0, idx - 1);
        if (items[next]) items[next].focus();
      } else if (ev.key === 'Tab') {
        var atEdge = ev.shiftKey ? idx <= 0 : idx >= items.length - 1;
        if (atEdge) { closeFileMenus(); if (btn) btn.focus(); ev.preventDefault(); }
      }
    });
  })();

  // Native downloads in the Android shell: WebView <a download> taps are
  // swallowed by the API proxy (intercepted responses never reach the
  // DownloadManager listener), and blob: ZIP downloads do not work in
  // Capacitor WebViews at all. Route both through the native plugin,
  // which streams with the session cookie into Downloads/HomeServer.
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[download]') : null;
    if (!a || !inAppShell()) return;
    e.preventDefault();
    var href = a.getAttribute('href') || '';
    var filename = a.getAttribute('download') || '';
    if (!filename) {
      try {
        var pp = new URLSearchParams(href.split('?')[1] || '').get('path') || '';
        filename = pp.split('/').pop() || 'download';
      } catch (err) { filename = 'download'; }
    }
    var plug = window.Capacitor.Plugins.ServerConfig;
    plug.downloadFile({ url: href, filename: filename }).then(function (r) {
      toast(r && r.ok ? ('Downloaded ' + filename) : ('Download failed' + (r && r.error ? ': ' + r.error : '')));
    }).catch(function () { toast('Download failed - check the connection and try again.', true); });
  }, true);

  // Thumb loads can time out behind the server generation queue (large
  // folders / later pages): retry failed thumb <img> loads with backoff
  // instead of leaving permanent broken tiles.
  document.addEventListener('error', function (e) {
    var t = e.target;
    if (!t || t.tagName !== 'IMG' || !t.src || t.src.indexOf('/api/files/thumb') === -1) return;
    var n = parseInt(t.getAttribute('data-retry') || '0', 10);
    if (n >= 3) return;
    t.setAttribute('data-retry', String(n + 1));
    var src = t.src;
    setTimeout(function () { t.src = src; }, 1200 * (n + 1));
  }, true);

  var searchTimer = null;
  $('fileSearch').addEventListener('input', function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () { state.filesPage = 0; loadFiles(state.path); saveNavSlice(); }, 300);
  });
  var fpv = $('filesPagePrevBtn');
  if (fpv) fpv.addEventListener('click', function () {
    if ((state.filesPage || 0) <= 0) return;
    state.filesPage--;
    saveNavSlice();
    if (state.filesServerPaged) loadFiles(state.path, false, true); else renderFiles();
  });
  var fnx = $('filesPageNextBtn');
  if (fnx) fnx.addEventListener('click', function () {
    state.filesPage = (state.filesPage || 0) + 1;
    saveNavSlice();
    if (state.filesServerPaged) loadFiles(state.path, false, true); else renderFiles();
  });
  $('refreshFilesBtn').addEventListener('click', function () { loadFiles(state.path, false, false, true); });

  $('fileSelectAll').addEventListener('change', function () {
    var all = selectableEntries().map(function (e) { return e.path; });
    state.selected.clear();
    if (this.checked) all.forEach(function (p) { state.selected.add(p); });
    renderFiles();
  });
  $('fileMoveAllBtn').addEventListener('click', function () {
    var paths = Array.from(state.selected);
    if (paths.length) openMovePicker(paths);
  });
  
  $('fileDownloadBtn').addEventListener('click', function () {
    var paths = Array.from(state.selected);
    if (!paths.length) return;
    state.transferActive = true;
    var btn = this; btn.disabled = true;
    var zipPlug = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.ServerConfig;
    if (inAppShell() && zipPlug && zipPlug.downloadZip) {
      zipPlug.downloadZip({ paths: paths }).then(function (r) {
        toast(r && r.ok ? ('Downloaded ' + (r.filename || 'download.zip')) : ('Download failed' + (r && r.error ? ': ' + r.error : '')));
      }).catch(function () { toast('Download failed - check the connection and try again.', true); })
        .then(function () { state.transferActive = false; btn.disabled = !state.selected.size; });
      return;
    }
    fetch('/api/files/download-zip', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'X-Home-App': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: paths })
    }).then(function (r) {
      if (r.status === 401) { loginRedirect(); throw new Error('Signed out.'); }
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (d) { throw new Error(d.error || ('Download failed (' + r.status + ')')); });
      var fname = 'download.zip';
      var cd = r.headers.get('Content-Disposition') || '';
      var m = cd.match(/filename="([^"]+)"/);
      if (m) fname = m[1];
      return r.blob().then(function (blob) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = fname;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
        toast('Downloading ' + fname);
      });
    }).catch(function (e) { toast(e.message, true); })
      .then(function () { state.transferActive = false; btn.disabled = !state.selected.size; });
  });
  $('fileDeleteAllBtn').addEventListener('click', function () {
    var paths = Array.from(state.selected);
    if (!paths.length) return;
    confirmAction('Move ' + paths.length + ' item(s) to trash?', 'You can restore them from Trash.', 'Move to trash', false, function () {
      apiJSON('/api/files/trash', 'POST', { paths: paths })
        .then(function () { toast('Moved ' + paths.length + ' item(s) to trash'); state.selected.clear(); loadFiles(state.path); })
        .catch(function (e) { toast(e.message, true); });
    });
  });

  $('newFolderBtn').addEventListener('click', function () {
    openActionModal({
      title: 'New folder', confirmLabel: 'Create folder',
      build: function (body) {
        body.innerHTML = '<label class="field"><span>Folder name</span><input type="text" id="actionInput" placeholder="e.g. holidays" required></label>';
      },
      onConfirm: function (body) {
        var name = body.querySelector('#actionInput').value.trim().replace(/^\/+|\/+$/g, '');
        if (!name || name.indexOf('/') >= 0) { setActionError('Enter a single folder name.'); return false; }
        var target = (state.path ? state.path.replace(/\/+$/, '') + '/' : '') + name;
        apiJSON('/api/files/folder', 'POST', { path: target })
          .then(function () { toast('Folder created'); loadFiles(state.path); })
          .catch(function (e) { toast(e.message, true); });
      }
    });
  });

  document.addEventListener('click', function(ev){
    var a = ev.target.closest ? ev.target.closest('a[download]') : null;
    if(!a) return;
    state.activeDownloads++; state.transferActive = true;
    var done=false;
    var finish=function(){ if(done) return; done=true; state.activeDownloads=Math.max(0,state.activeDownloads-1); if(!state.activeDownloads) state.transferActive=false; };
    setTimeout(finish, 60000);
    window.addEventListener('focus', function h(){ finish(); window.removeEventListener('focus',h); });
  }, true);
  var activeUploadXhrs = new Set();
  function uploadOne(file, idx, total, destPath, onProgress, label, silent) {
    var status = $('uploadStatus');
    var lastBucket = -1;
    var startedAt = Date.now();
    state.transferActive = true;
    return new Promise(function (resolve, reject) {
      var fd = new FormData();
      fd.append('path', destPath);
      fd.append('file', file);
      var xhr = new XMLHttpRequest();
      activeUploadXhrs.add(xhr);
      xhr.open('POST', '/api/files/upload');
      xhr.setRequestHeader('X-Home-App', '1');
      xhr.upload.onprogress = function (e) {
        if (silent) { if (onProgress) onProgress(e.lengthComputable ? Math.round((e.loaded / Math.max(1, e.total)) * 100) : null, e.loaded); return; }
        var pct = e.lengthComputable ? Math.round((e.loaded / Math.max(1, e.total)) * 100) : null;
        var bucket = pct === null ? -2 : Math.floor(pct / 5); // throttle status/AT updates
        if (bucket === lastBucket) return;
        lastBucket = bucket;
        status.innerHTML = '<span class="spinner" aria-hidden="true"></span><span></span>';
        var etaText='';
        if(e.lengthComputable && e.loaded>0){
          var elapsed=(Date.now()-startedAt)/1000;
          if(elapsed>0.5){ var bps=e.loaded/elapsed; state.lastBandwidthBps=bps; var remain=(e.total-e.loaded)/bps; etaText=' · '+fmtRate(bps)+' · '+fmtDuration(remain)+' left'; }
        }
        status.lastElementChild.textContent = 'Uploading ' + (idx + 1) + '/' + total + ': ' + (label || file.name) +
          (pct === null ? ' …' : ' (' + pct + '%)') + etaText;
        if (onProgress) onProgress(pct);
      };
      xhr.onload = function () { activeUploadXhrs.delete(xhr);
        state.transferActive = false;
        var data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch (err) { /* ignore */ }
        if (xhr.status === 401) { loginRedirect(); reject(new Error('Signed out.')); return; }
        if (xhr.status === 403 && data.code === 'PASSWORD_CHANGE_REQUIRED') {
          showView('profile');
          reject(new Error(data.error || 'You must change your password first.'));
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error(data.error || ('Upload failed (' + xhr.status + ')')));
      };
      xhr.onerror = function () { state.transferActive = false; reject(new Error('Upload failed — connection error.')); };

        activeUploadXhrs.delete(xhr);
        if (xhr._pauseAbort) { var pe = new Error('Paused'); pe.code = 'PAUSED'; reject(pe); return; }
      xhr.onabort = function () { state.transferActive = false; reject(new Error('Upload cancelled.')); };
      xhr.onabort = function () { activeUploadXhrs.delete(xhr); var ae = new Error(xhr._pauseAbort ? 'Paused' : 'Upload cancelled.'); ae.code = xhr._pauseAbort ? 'PAUSED' : 'ABORTED'; reject(ae); };
      xhr.send(fd);
    });
  }

    /* -------- upload engine: bounded-parallel queue, pause/resume, lot ETA -------- */
  var uploadControl = { paused: false, stopped: false, running: false };
  function sleepMs(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function pauseUploads() {
    uploadControl.paused = true;
    activeUploadXhrs.forEach(function (x) { x._pauseAbort = true; try { x.abort(); } catch (e) {} });
    updateUploadPanel();
  }
  function runUploadJobs(jobs, opts) {
    opts = opts || {};
    var concurrency = 3;
    var totalBytes = jobs.reduce(function (sum, j) { return sum + j.file.size; }, 0);
    var doneBytes = 0, doneCount = 0, failed = 0, firstErr = '';
    var inFlight = {};
    var lastBytes = 0, lastT = Date.now(), rate = 0;
    var queue = jobs.slice();
    uploadControl = { paused: false, stopped: false, running: true };
    state.transferActive = true;
    function lotLine() {
      var inflightBytes = 0;
      Object.keys(inFlight).forEach(function (k) { inflightBytes += inFlight[k] || 0; });
      var cur = doneBytes + inflightBytes;
      var now = Date.now();
      if (now - lastT >= 500) {
        var r = (cur - lastBytes) / ((now - lastT) / 1000);
        if (r > 0) rate = rate ? (rate * 0.6 + r * 0.4) : r;
        lastBytes = cur; lastT = now;
      }
      var remain = Math.max(0, totalBytes - cur);
      var eta = rate > 0 ? fmtDuration(remain / rate) : '';
      var el = $('uploadLotLine');
      if (el) el.textContent = 'Lot: ' + doneCount + '/' + jobs.length + ' files \u00b7 ' + fmtSize(cur) + ' / ' + fmtSize(totalBytes) + (rate ? ' \u00b7 ' + fmtRate(rate) : '') + (eta ? ' \u00b7 lot ' + eta + ' left' : '');
      return cur;
    }
    function waitWhilePaused() {
      return (function loop() {
        if (uploadControl.stopped || !uploadControl.paused) return Promise.resolve();
        return sleepMs(200).then(loop);
      })();
    }
    function worker() {
      if (uploadControl.stopped || !queue.length) return Promise.resolve();
      var job = queue.shift();
      var myIdx = jobs.indexOf(job);
      return waitWhilePaused().then(function () {
        if (uploadControl.stopped) return;
        return uploadOne(job.file, myIdx, jobs.length, job.dest, function (pct, loaded) {
          inFlight[myIdx] = loaded || 0; lotLine();
        }, job.label, true).then(function () {
          delete inFlight[myIdx];
          doneCount++; doneBytes += job.file.size;
          if (opts.onFileDone) opts.onFileDone(job);
          lotLine();
        }, function (e) {
          delete inFlight[myIdx];
          if ((e && e.code === 'PAUSED') || uploadControl.paused) { queue.unshift(job); return waitWhilePaused().then(worker); }
          failed++; if (!firstErr) firstErr = e.message;
          lotLine();
        });
      }).then(function () { return waitWhilePaused().then(worker); });
    }
    var workers = [];
    for (var w = 0; w < concurrency; w++) workers.push(worker());
    updateUploadPanel();
    return Promise.all(workers).then(function () {
      uploadControl.running = false;
      state.transferActive = false;
      updateUploadPanel();
      if (opts.onDone) opts.onDone(doneCount, failed, firstErr);
      return { ok: doneCount, failed: failed, firstErr: firstErr };
    });
  }
  function stopUploadQueue() {
    uploadControl.stopped = true;
    uploadControl.paused = false;
    activeUploadXhrs.forEach(function (x) { x._pauseAbort = true; try { x.abort(); } catch (e) {} });
  }

  function uploadFilesTo(destPath, files, after) {
    var jobs = files.map(function (f) { return { file: f, dest: destPath, label: f.name }; });
    return runUploadJobs(jobs, {
      onDone: function (ok, failed, firstErr) {
        var status = $('uploadStatus'); if (status) status.innerHTML = '';
        if (failed && ok) toast(ok + ' uploaded, ' + failed + ' failed: ' + firstErr, true);
        else if (failed) toast('Upload failed: ' + firstErr, true);
        else toast(files.length > 1 ? ('\u2713 ' + ok + ' files uploaded successfully') : '\u2713 File uploaded successfully');
        invalidateGetCache('');
        if (after) after();
      }
    });
  }

  $('uploadInput').addEventListener('change', function () {
    var files = Array.prototype.slice.call(this.files || []);
    this.value = '';
    if (!files.length) return;
    uploadFilesTo(state.path, files, function () { loadFiles(state.path); });
  });
  /* -------- folder upload (picker + drag-and-drop, preserves tree) -------- */
  function joinDest(base, rel) {
    var b = (base || '').replace(/\/+$/, '');
    return b ? (b + '/' + rel) : rel;
  }
  
  /* -------- resumable upload sessions (survive refresh) -------- */
  var UPLOAD_SESS_KEY = 'hs-upload-session';
  function pendingSession() {
    try { return JSON.parse(localStorage.getItem(UPLOAD_SESS_KEY) || 'null'); } catch (e) { return null; }
  }
  function savePendingSession(sess) {
    try { localStorage.setItem(UPLOAD_SESS_KEY, JSON.stringify(sess)); } catch (e) {}
  }
  function clearPendingSession(sess) {
    try { localStorage.removeItem(UPLOAD_SESS_KEY); } catch (e) {}
    if (sess && sess.id) api('/api/files/upload-session/' + encodeURIComponent(sess.id), { method: 'DELETE' }).catch(function () {});
    refreshResumeBar();
  }
  function refreshResumeBar() { updateUploadPanel(); }
  function updateUploadPanel() {
    var panel = $('uploadPanel');
    if (!panel) return;
    var sess = pendingSession();
    var running = uploadControl.running;
    var show = running || (sess && sess.id && has('files.upload'));
    panel.hidden = !show;
    if (!show) return;
    var txt = $('uploadResumeText');
    if (txt) {
      if (running) txt.textContent = uploadControl.paused ? 'Paused.' : 'Uploading\u2026';
      else if (sess) txt.textContent = 'Upload interrupted: ' + (sess.done || []).length + ' of ' + sess.items.length + ' file(s) done' + (sess.dest ? ' into ' + sess.dest : '') + '.';
    }
    var pb = $('uploadPauseBtn'), rb = $('uploadResumeBtn');
    if (pb) pb.disabled = !running || uploadControl.paused;
    if (rb) rb.disabled = !(uploadControl.paused || (!running && sess));
    // Connected progress steps, driven only by real session state:
    // Upload = transfers running, Saved = session marks complete, Done = lot finished.
    var allSaved = !!(sess && sess.items && sess.items.length && sess.done && sess.done.length >= sess.items.length);
    var stepCls = {
      upload: running ? (uploadControl.paused ? 'is-paused' : 'is-active') : (allSaved ? 'is-done' : ''),
      saved: allSaved ? 'is-done' : '',
      done: (!running && allSaved) ? 'is-done' : ''
    };
    document.querySelectorAll('.up-step').forEach(function (el) {
      el.className = 'up-step' + (stepCls[el.dataset.step] ? ' ' + stepCls[el.dataset.step] : '');
    });
    var links = document.querySelectorAll('.up-link');
    if (links[0]) links[0].classList.toggle('is-done', !!(running || allSaved));
    if (links[1]) links[1].classList.toggle('is-done', allSaved);
  }
function createUploadSession(destPath, items) {
    var sum = uploadSummary(destPath, items);
    toast('Upload queued: ' + sum.text + ' (progress is logged \u2014 refresh-safe)', false);
    return apiJSON('/api/files/upload-session', 'POST', {
      dest: destPath,
      summary: sum.summary,
      items: items.map(function (it) { return { rel: it.rel, size: it.file.size }; })
    }).then(function (r) {
      var sess = { id: r.session.id, dest: destPath, items: items.map(function (it) { return { rel: it.rel, size: it.file.size }; }), done: [] };
      savePendingSession(sess);
      refreshResumeBar();
      return sess;
    }).catch(function () { return null; });
  }
  function markSessionDone(sess, rel) {
    if (!sess || !sess.id) return;
    if (sess.done.indexOf(rel) < 0) sess.done.push(rel);
    savePendingSession(sess);
    refreshResumeBar();
    apiJSON('/api/files/upload-session/' + encodeURIComponent(sess.id) + '/complete', 'POST', { rel: rel }).catch(function () {});
  }
  function checkPendingUploadSession() {
    var sess = pendingSession();
    refreshResumeBar();
    cachedGet('files|upsess', '/api/files/upload-sessions', 15000).then(function (r) {
      var list = (r && r.sessions) || [];
      var active = null;
      list.forEach(function (x) { if (x.done < x.total) active = x; });
      if (!active) return;
      if (!sess || sess.id !== active.id) {
        // Adopt the newest server-side session (e.g. after refresh with
        // multiple sessions started from this browser).
        api('/api/files/upload-session/' + encodeURIComponent(active.id)).then(function (r2) {
          if (!r2 || !r2.session) return;
          var done = [];
          var items = [];
          Object.keys(r2.session.files || {}).sort().forEach(function (rel) {
            var f = r2.session.files[rel];
            items.push({ rel: rel, size: f.size });
            if (f.done) done.push(rel);
          });
          sess = { id: r2.session.id, dest: r2.session.dest, items: items, done: done };
          savePendingSession(sess);
          refreshResumeBar();
        }).catch(function () {});
        return;
      }
      // Reconcile local done-list with server truth.
      api('/api/files/upload-session/' + encodeURIComponent(sess.id)).then(function (r2) {
        if (r2 && r2.session) {
          var done = [];
          Object.keys(r2.session.files || {}).forEach(function (rel) { if (r2.session.files[rel].done) done.push(rel); });
          sess.done = done;
          savePendingSession(sess);
          if (done.length >= sess.items.length) { clearPendingSession(sess); return; }
          refreshResumeBar();
        }
      }).catch(function () {});
    }).catch(function () {});
  }
function resumeUploadSession() {
    var sess = pendingSession();
    if (!sess) return;
    var doneSet = {};
    (sess.done || []).forEach(function (r) { doneSet[r] = true; });
    var input = document.createElement('input');
    input.type = 'file';
    input.setAttribute('webkitdirectory', '');
    input.multiple = true;
    input.addEventListener('change', function () {
      var files = Array.prototype.slice.call(input.files || []);
      if (!files.length) return;
      var picked = {};
      files.forEach(function (f) {
        var rel = (f.webkitRelativePath || f.name).replace(/\\/g, '/');
        // picker rel starts with the chosen folder name; session rels do too.
        picked[rel] = f;
        // also index by basename-tail for folders picked one level up
        var parts = rel.split('/');
        if (parts.length > 1) picked[parts.slice(1).join('/')] = f;
      });
      var remaining = [];
      var missing = [];
      sess.items.forEach(function (it) {
        if (doneSet[it.rel]) return;
        var f = picked[it.rel];
        if (!f) { // try matching by suffix (picked parent of the original folder)
          for (var k in picked) { if (k.length >= it.rel.length && k.slice(-it.rel.length) === it.rel) { f = picked[k]; break; } }
        }
        if (f && f.size === it.size) remaining.push({ file: f, rel: it.rel });
        else missing.push(it.rel);
      });
      if (!remaining.length) { toast('No matching files found in the selected folder (need the same folder as before).', true); return; }
      if (missing.length) toast('Resuming: ' + remaining.length + ' file(s) to go, ' + missing.length + ' not found in the selected folder.', true);
      uploadFolderFiles(sess.dest, remaining, function () { loadFiles(sess.dest); }, sess);
    });
    clickFileInput(input);
  }
  document.addEventListener('click', function (e) {
    if (e.target && e.target.id === 'uploadPauseBtn') pauseUploads();
    if (e.target && e.target.id === 'uploadResumeBtn') {
      if (uploadControl.running && uploadControl.paused) { uploadControl.paused = false; updateUploadPanel(); }
      else resumeUploadSession();
    }
    if (e.target && e.target.id === 'uploadResumeDiscard') { clearPendingSession(pendingSession()); toast('Upload session discarded'); }
  });

  function uploadFolderFiles(destPath, items, after, existingSess) {
    var sess = existingSess || null;
    var dirs = {};
    items.forEach(function (it) {
      var idx = it.rel.lastIndexOf('/');
      if (idx > 0) {
        var parts = it.rel.slice(0, idx).split('/');
        for (var i = 1; i <= parts.length; i++) dirs[parts.slice(0, i).join('/')] = true;
      }
    });
    var dirList = Object.keys(dirs).sort(function (a, b) { return a.length - b.length; });
    var jobs = items.map(function (it) {
      var relDir = it.rel.slice(0, it.rel.lastIndexOf('/'));
      var dest = relDir && relDir !== it.rel ? joinDest(destPath, relDir) : destPath;
      return { file: it.file, dest: dest, label: it.rel, rel: it.rel };
    });
    var chain = sess ? Promise.resolve(sess) : createUploadSession(destPath, items).then(function (r) { sess = r; });
    dirList.forEach(function (d) {
      chain = chain.then(function () {
        return apiJSON('/api/files/folder', 'POST', { path: joinDest(destPath, d) })
          .catch(function () { /* exists / raced - uploads will surface real errors */ });
      });
    });
    return chain.then(function () {
      return runUploadJobs(jobs, {
        onFileDone: function (job) { markSessionDone(sess, job.rel); },
        onDone: function (ok, failed, firstErr) {
          if (sess && sess.done && sess.done.length >= sess.items.length) clearPendingSession(sess);
          if (failed) toast('Folder upload: ' + ok + ' ok, ' + failed + ' failed' + (firstErr ? ': ' + firstErr : ''), true);
          else toast('Folder uploaded: ' + ok + ' file(s)');
          invalidateGetCache('');
          if (after) after();
        }
      });
    });
  }

  // At the Files root there is no valid upload destination (server rejects
  // dest=""), so Upload Folder first asks which folder to upload into.
  function pickUploadDest(onPick) {
    var picker = { path: '' };
    openActionModal({
      title: 'Upload folder into',
      confirmLabel: 'Choose folder',
      build: function (body) {
        body.innerHTML = '<p class="muted small">Destination folder: <strong id="uploadDestCurrent"></strong></p>' +
          '<div id="uploadDestDirList" style="display:flex;flex-direction:column;gap:0.4rem;max-height:260px;overflow:auto"></div>';
        renderUploadDestDirs();
      },
      onConfirm: function () {
        if (!picker.path || picker.path === 'personal') { setActionError('Pick a folder inside an area.'); return false; }
        onPick(picker.path);
      }
    });
    function renderUploadDestDirs() {
      var label = $('uploadDestCurrent');
      var list = $('uploadDestDirList');
      if (!label || !list) return;
      label.textContent = picker.path || 'Home - choose an area';
      $('actionConfirm').disabled = !picker.path || picker.path === 'personal';
      api('/api/files?path=' + encodeURIComponent(picker.path)).then(function (data) {
        var dirs = (data.entries || []).filter(function (en) { return en.type === 'dir'; });
        var html = '';
        if (picker.path) html += '<button type="button" class="btn small-btn" data-upload-dest-up="1" style="justify-content:flex-start">Up one level</button>';
        html += dirs.map(function (d) {
          return '<button type="button" class="btn small-btn" data-upload-dest-dir="' + esc(d.path) + '" style="justify-content:flex-start">' + svgIcon('folder') + esc(d.name) + '</button>';
        }).join('');
        if (!dirs.length) html += '<p class="muted small">No subfolders here.</p>';
        list.innerHTML = html;
        list.querySelectorAll('[data-upload-dest-dir]').forEach(function (b) {
          b.addEventListener('click', function () { picker.path = b.dataset.uploadDestDir; renderUploadDestDirs(); });
        });
        var up = list.querySelector('[data-upload-dest-up]');
        if (up) up.addEventListener('click', function () { picker.path = logicalParentStr(picker.path); renderUploadDestDirs(); });
      }).catch(function (e) { setActionError(e.message); });
    }
  }

  function pickFolder(dest) {
    if (!dest || dest === 'personal') { pickUploadDest(pickFolder); return; }
    var input = document.createElement('input');
    input.type = 'file';
    input.setAttribute('webkitdirectory', '');
    input.multiple = true;
    input.addEventListener('change', function () {
      var files = Array.prototype.slice.call(input.files || []);
      if (!files.length) return;
      var items = files.map(function (f) { return { file: f, rel: (f.webkitRelativePath || f.name).replace(/\\/g, '/') }; });
      uploadFolderFiles(dest, items, function () { if (dest === state.path) loadFiles(state.path); });
    });
    clickFileInput(input);
  }
  var folderBtn = $('uploadFolderBtn');
  if (folderBtn) folderBtn.addEventListener('click', function () { pickFolder(state.path); });
  var filesView = $('view-files');
  if (filesView) {
    filesView.addEventListener('dragover', function (e) { e.preventDefault(); });
    filesView.addEventListener('drop', function (e) {
      e.preventDefault();
      if (!has('files.upload')) return;
      var dt = e.dataTransfer; if (!dt) return;
      var items = [];
      var entries = [];
      if (dt.items && dt.items.length && dt.items[0].webkitGetAsEntry) {
        for (var i = 0; i < dt.items.length; i++) { var en = dt.items[i].webkitGetAsEntry(); if (en) entries.push(en); }
      }
      function walk(entry, prefix) {
        return new Promise(function (resolve) {
          if (entry.isFile) {
            entry.file(function (f) { items.push({ file: f, rel: prefix + entry.name }); resolve(); }, function () { resolve(); });
          } else if (entry.isDirectory) {
            var reader = entry.createReader();
            var readAll = function () {
              reader.readEntries(function (list) {
                if (!list.length) { resolve(); return; }
                var seq = Promise.resolve();
                list.forEach(function (ch) { seq = seq.then(function () { return walk(ch, prefix + entry.name + '/'); }); });
                seq.then(readAll);
              }, function () { resolve(); });
            };
            readAll();
          } else resolve();
        });
      }
      var jobs = entries.length ? Promise.all(entries.map(function (en) { return walk(en, ''); }))
        : Promise.resolve().then(function () {
            Array.prototype.slice.call(dt.files || []).forEach(function (f) { items.push({ file: f, rel: f.webkitRelativePath || f.name }); });
          });
      jobs.then(function () {
        if (items.length) uploadFolderFiles(state.path, items, function () { loadFiles(state.path); });
      });
    });
  }


  /* ---------------- preview ---------------- */
  
  function previewNavList() {
    return state.entries.filter(function (e) {
      if (e.type === 'dir') return false;
      var nm = (e.name || '').toLowerCase();
      var ext = (nm.split('.').pop() || '');
      return isImage(nm) || isVideo(nm) || ext === 'pdf' || ['txt','md','json','log','csv','js','css','xml','yml','yaml'].indexOf(ext) >= 0;
    });
  }
  function updatePreviewNav(p) {
    var list = previewNavList();
    var idx = -1;
    list.forEach(function (e, i) { if (e.path === p) idx = i; });
    var prev = $('previewPrev'), next = $('previewNext');
    if (!prev || !next) return;
    var show = idx >= 0 && list.length > 1;
    prev.hidden = !show; next.hidden = !show;
    prev.disabled = !show || idx <= 0;
    next.disabled = !show || idx >= list.length - 1;
    prev.onclick = function () { if (idx > 0) preview(list[idx - 1].path, list[idx - 1].name); };
    next.onclick = function () { if (idx >= 0 && idx < list.length - 1) preview(list[idx + 1].path, list[idx + 1].name); };
  }
  document.addEventListener('keydown', function (e) {
    var bd = $('previewBackdrop');
    if (!bd || !bd.classList.contains('open')) return;
    if (e.key === 'ArrowLeft') { var pv = $('previewPrev'); if (pv && !pv.disabled) pv.click(); }
    if (e.key === 'ArrowRight') { var nx = $('previewNext'); if (nx && !nx.disabled) nx.click(); }
  });
  function preview(p, name) {
    $('previewTitle').textContent = name;
    $('previewDownload').href = contentUrl(p);
    updatePreviewNav(p);
    var body = $('previewBody');
    var ext = (name.split('.').pop() || '').toLowerCase();
    var textExts = ['txt', 'md', 'json', 'log', 'csv', 'js', 'css', 'xml', 'yml', 'yaml'];
    var previewable = isImage(name) || isVideo(name) || ext === 'pdf' || textExts.indexOf(ext) >= 0;
    var favWrap = $('previewFavWrap'), fav = $('previewFav');
    favWrap.hidden = !(previewable && has('files.pin'));
    favWrap.textContent = state.favSet.has(p) ? '\u2605' : '\u2606';
    favWrap.setAttribute('aria-pressed', state.favSet.has(p) ? 'true' : 'false');
    favWrap.classList.toggle('on', state.favSet.has(p));
    favWrap.dataset.path = p;
    if (isImage(name)) {
      // Progressive: show the 320px thumb instantly (already in the browser
      // cache from the grid), then swap in the 1280px preview when ready.
      var img = document.createElement('img');
      img.className = 'preview-img';
      img.alt = name;
      img.onload = function () { if (body.contains(img) || !body.querySelector('.preview-img')) body.replaceChildren(img); };
      img.onerror = function () { body.innerHTML = '<p class="muted">Preview unavailable for this image — use Download.</p>'; };
      img.src = thumbUrl(p, 'thumb', entryModTimes[p]);
      body.replaceChildren(img);
      var hi = new Image();
      hi.onload = function () {
        if (img.isConnected) { img.src = hi.src; }
      };
      hi.onerror = function () { /* keep the 320px thumb on screen */ };
      hi.src = thumbUrl(p, 'preview', entryModTimes[p]);
    } else if (isVideo(name)) {
      body.innerHTML = '<video controls preload="metadata" src="' + esc(contentUrl(p)) + '"></video>';
    } else if (ext === 'pdf') {
      body.innerHTML = '<iframe title="PDF preview" src="' + esc(contentUrl(p)) + '"></iframe>';
    } else if (textExts.indexOf(ext) >= 0) {
      body.innerHTML = '<p class="muted">Loading text preview…</p>';
      fetch(contentUrl(p), { headers: { 'X-Home-App': '1' } })
        .then(function (r) {
          if (!r.body || !r.body.getReader) return r.text().then(function (t) { return { text: t, truncated: false }; });
          var reader = r.body.getReader();
          var chunks = [], total = 0, LIMIT = 200000;
          function pump() {
            return reader.read().then(function (res) {
              if (res.done) return { bytes: chunks, truncated: total > LIMIT };
              total += res.value.length;
              if (total <= LIMIT) { chunks.push(res.value); return pump(); }
              var keep = res.value.slice(0, Math.max(0, LIMIT - (total - res.value.length)));
              if (keep.length) chunks.push(keep);
              reader.cancel();
              return { bytes: chunks, truncated: true };
            });
          }
          return pump().then(function (out) {
            if (out.text !== undefined) return out;
            var buf = new Uint8Array(out.bytes.reduce(function (a, c) { return a + c.length; }, 0));
            var off = 0;
            out.bytes.forEach(function (c) { buf.set(c, off); off += c.length; });
            return { text: new TextDecoder().decode(buf), truncated: out.truncated };
          });
        })
        .then(function (out) {
          body.innerHTML = '<pre class="text-preview"></pre>';
          body.querySelector('pre').textContent = out.truncated ? out.text + '\n… (truncated)' : out.text;
        })
        .catch(function () { body.innerHTML = '<p class="muted">Preview failed — use Download.</p>'; });
    } else {
      body.innerHTML = '<p class="muted">No inline preview for this file type. Use Download to open it.</p>';
    }
    openModal($('previewBackdrop'), $('previewClose'));
  }
  $('previewFavWrap').addEventListener('click', function () {
    var p = this.dataset.path;
    if (!p) return;
    var pinned = !state.favSet.has(p);
    var btn = this;
    apiJSON('/api/files/pin', 'POST', { path: p, pinned: pinned }).then(function () {
      if (pinned) state.favSet.add(p); else state.favSet.delete(p);
      btn.textContent = pinned ? '\u2605' : '\u2606';
      btn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
      btn.classList.toggle('on', pinned);
      toast(pinned ? 'Added to favourites' : 'Removed from favourites');
      if (state.view === 'portal') loadPortal();
      else renderFiles();
    }).catch(function (e) { toast(e.message, true); });
  });
  $('previewClose').addEventListener('click', function () {
    $('previewBody').innerHTML = '';
    closeModal($('previewBackdrop'));
  });
  $('previewBackdrop').addEventListener('click', function (e) {
    if (e.target === this) $('previewClose').click();
  });
  $('wifiQrClose').addEventListener('click', function () {
    $('wifiQrBody').innerHTML = '';
    closeModal($('wifiQrBackdrop'));
  });
  $('wifiQrBackdrop').addEventListener('click', function (e) {
    if (e.target === this) $('wifiQrClose').click();
  });

  /* ---------------- notepad ---------------- */
  function loadNotesList() {
    document.querySelectorAll('[data-notes-scope]').forEach(function (b) {
      b.classList.toggle('active', b.dataset.notesScope === state.notesScope);
    });
    var canWriteShared = has('notes.write');
    $('newNoteBtn').classList.toggle('hidden', state.notesScope === 'shared' && !canWriteShared);
    var q = $('noteSearch').value.trim();
    cachedGet('notes|' + state.notesScope + '|' + q, '/api/notes?scope=' + state.notesScope + (q ? '&q=' + encodeURIComponent(q) : ''), 30000).then(function (data) {
      var notes = data.notes || [];
      var NOTES_PAGE = 5; // UAT: notepad pagination, all platforms
      var npages = Math.max(1, Math.ceil(notes.length / NOTES_PAGE));
      if (state.notesPage > npages - 1) state.notesPage = npages - 1;
      if (state.notesPage < 0) state.notesPage = 0;
      var pager = $('notesPager');
      if (pager) {
        pager.hidden = notes.length <= NOTES_PAGE;
        $('notesPageInfo').textContent = 'Page ' + (state.notesPage + 1) + ' of ' + npages;
        $('notesPrevBtn').disabled = state.notesPage <= 0;
        $('notesNextBtn').disabled = state.notesPage >= npages - 1;
      }
      $('notesEmpty').hidden = notes.length > 0;
      var pageNotes = notes.slice(state.notesPage * NOTES_PAGE, (state.notesPage + 1) * NOTES_PAGE);
      $('notesList').innerHTML = pageNotes.map(function (n) {
        var canDelete = n.scope === 'personal' ? n.owner === state.me.username : (n.owner === state.me.username || state.me.role === 'admin');
        return '<div class="card note-card" data-note-open="' + esc(n.id) + '" tabindex="0" role="button" aria-label="Open note ' + esc(n.title) + '">' +
          '<h3 class="note-title">' + esc(n.title) + '</h3>' +
          '<div class="note-body">' + esc(n.body || '') + '</div>' +
          '<div class="note-meta">Updated ' + esc(fmtDate(n.updatedAt)) + ' by ' + esc(n.updatedBy || n.owner) + (n.scope === 'shared' && n.owner !== n.updatedBy ? ' · by ' + esc(n.owner) : '') + '</div>' +
          '<div class="row-actions note-actions"><button type="button" class="btn small-btn" data-note-edit="' + esc(n.id) + '" aria-label="Edit note"><span class="lbl-text">Edit</span><span class="lbl-icon" aria-hidden="true">&#x270E;</span></button>' +
          (canDelete ? '<button type="button" class="btn small-btn danger" data-note-delete="' + esc(n.id) + '" aria-label="Delete note"><span class="lbl-text">Delete</span><span class="lbl-icon" aria-hidden="true">&#x1F5D1;</span></button>' : '') +
          '</div></div>';
      }).join('');
      $('notesList').querySelectorAll('[data-note-open]').forEach(function (card) {
        function openIt() {
          var found = notes.filter(function (x) { return x.id === card.dataset.noteOpen; })[0];
          if (found) openNoteEditor(found);
        }
        card.addEventListener('click', openIt);
        card.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && ev.target === card) { ev.preventDefault(); openIt(); } });
      });
      $('notesList').querySelectorAll('[data-note-edit]').forEach(function (b) {
        b.addEventListener('click', function (ev) {
          ev.stopPropagation();
          var found = notes.filter(function (x) { return x.id === b.dataset.noteEdit; })[0];
          if (found) openNoteEditor(found);
        });
      });
      $('notesList').querySelectorAll('[data-note-delete]').forEach(function (b) {
        b.addEventListener('click', function (ev) {
          ev.stopPropagation();
          var found = notes.filter(function (x) { return x.id === b.dataset.noteDelete; })[0];
          confirmAction('Delete note?', found ? ('Delete “' + found.title + '”? This cannot be undone.') : 'This cannot be undone.', 'Delete note', true, function () {
            api('/api/notes/' + encodeURIComponent(b.dataset.noteDelete), { method: 'DELETE' })
              .then(function () { toast('Note deleted'); loadNotesList(); })
              .catch(function (e) { toast(e.message, true); });
          });
        });
      });
    }).catch(function (e) { toast(e.message, true); });
  }

  function openNoteEditor(note) {
    var isNew = !note;
    var initialScope = note ? note.scope : state.notesScope;
    var canWriteShared = has('notes.write');
    openActionModal({
      title: isNew ? 'New note' : 'Edit note',
      confirmLabel: isNew ? 'Create note' : 'Save note',
      build: function (body) {
        body.innerHTML =
          '<label class="field"><span>Title</span><input type="text" id="noteTitle" maxlength="120" value="' + esc(note ? note.title : '') + '" required></label>' +
          '<label class="field"><span>Where</span><select id="noteScope">' +
          '<option value="personal"' + (initialScope === 'personal' ? ' selected' : '') + '>Personal (only me)</option>' +
          '<option value="shared"' + (initialScope === 'shared' ? ' selected' : '') + (canWriteShared ? '' : ' disabled') + '>Shared (everyone signed in)</option>' +
          '</select></label>' +
          '<label class="field"><span>Note</span><textarea id="noteBody" rows="12" style="width:100%;min-height:220px">' + esc(note ? note.body : '') + '</textarea></label>' +
          '<p class="muted small" id="noteCount"></p>';
        var ta = body.querySelector('#noteBody');
        var counter = body.querySelector('#noteCount');
        var update = function () { counter.textContent = ta.value.length + ' / 200000 characters'; };
        ta.addEventListener('input', update);
        update();
      },
      onConfirm: function (body) {
        var title = body.querySelector('#noteTitle').value.trim();
        var text = body.querySelector('#noteBody').value;
        var scope = body.querySelector('#noteScope').value;
        if (!title) { setActionError('Title is required.'); return false; }
        if (text.length > 200000) { setActionError('Note is too large (max 200,000 characters).'); return false; }
        var promise = isNew
          ? apiJSON('/api/notes', 'POST', { title: title, body: text, scope: scope })
          : apiJSON('/api/notes/' + encodeURIComponent(note.id), 'PUT', { title: title, body: text, scope: scope });
        promise.then(function () {
          toast(isNew ? 'Note created' : 'Note saved');
          state.notesScope = scope;
          loadNotesList();
        }).catch(function (e) { toast(e.message, true); });
      }
    });
  }

  document.querySelectorAll('[data-notes-scope]').forEach(function (b) {
    b.addEventListener('click', function () {
      state.notesScope = b.dataset.notesScope;
      state.notesPage = 0;
      loadNotesList();
    });
  });
  var noteSearchTimer = null;
  $('noteSearch').addEventListener('input', function () {
    clearTimeout(noteSearchTimer);
    noteSearchTimer = setTimeout(function () { state.notesPage = 0; loadNotesList(); }, 300);
  });
  $('notesPrevBtn').addEventListener('click', function () { if (state.notesPage > 0) { state.notesPage--; loadNotesList(); } });
  $('notesNextBtn').addEventListener('click', function () { state.notesPage++; loadNotesList(); });
  $('newNoteBtn').addEventListener('click', function () { openNoteEditor(null); });

  /* ---------------- trash ---------------- */
  function updateTrashBulk(total) {
    var n = state.trashSelected.size;
    $('trashSelectedCount').textContent = n ? (n + ' selected') : '';
    $('trashDeleteAllBtn').disabled = !n || !has('files.permanent_delete');
    $('trashRestoreBtn').disabled = !n || !has('files.restore');
    var all = $('trashSelectAll');
    all.checked = total > 0 && n === total;
    all.indeterminate = n > 0 && n < total;
  }
  $('trashSelectAll').addEventListener('change', function () {
    state.trashSelected.clear();
    if (this.checked) {
      document.querySelectorAll('[data-trash-select]').forEach(function (cb) { state.trashSelected.add(cb.dataset.trashSelect); cb.checked = true; });
    } else {
      document.querySelectorAll('[data-trash-select]').forEach(function (cb) { cb.checked = false; });
    }
    var boxes = document.querySelectorAll('[data-trash-select]').length;
    updateTrashBulk(boxes);
  });

  $('trashRestoreBtn').addEventListener('click', function () {
    var ids = Array.from(state.trashSelected);
    if (!ids.length) return;
    var chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () { return apiJSON('/api/files/trash/restore', 'POST', { id: id }); });
    });
    chain.then(function () { toast('Restored ' + ids.length + ' item(s)'); state.trashSelected.clear(); loadTrash(); loadFiles(state.path); })
      .catch(function (e) { toast(e.message, true); loadTrash(); });
  });
  $('trashDeleteAllBtn').addEventListener('click', function () {
    var ids = Array.from(state.trashSelected);
    if (!ids.length) return;
    confirmAction('Expunge ' + ids.length + ' item(s)?', 'This permanently deletes the selected trash items. This cannot be undone.', 'Expunge', true, function () {
      // Thanos dust-fade first (skipped under reduced-motion), then delete.
      var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      var delay = reduceMotion ? 0 : 650;
      if (!reduceMotion) {
        ids.forEach(function (id) {
          var el = document.querySelector('.trash-item[data-trash-id="' + id + '"]');
          if (el) el.classList.add('expunging');
        });
      }
      setTimeout(function () {
        var chain = Promise.resolve();
        ids.forEach(function (id) {
          chain = chain.then(function () { return api('/api/files/trash/' + encodeURIComponent(id), { method: 'DELETE' }); });
        });
        chain.then(function () { toast('Expunged ' + ids.length + ' item(s)'); state.trashSelected.clear(); loadTrash(); })
          .catch(function (e) { toast(e.message, true); loadTrash(); });
      }, delay);
    });
  });
  function trashPageSize() { return window.innerWidth <= 680 ? 10 : 15; } // UAT: mobile 10/page, Tab+Laptop 15/page
  var trashBucket = null;
  $('trashPrevBtn').addEventListener('click', function () { if (state.trashPage > 0) { state.trashPage--; loadTrash(); } });
  $('trashNextBtn').addEventListener('click', function () { state.trashPage++; loadTrash(); });
  var trashResizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(trashResizeTimer);
    trashResizeTimer = setTimeout(function () {
      var b = trashPageSize();
      if (trashBucket !== null && b !== trashBucket && state.view === 'trash') { state.trashPage = 0; loadTrash(); }
      trashBucket = b;
    }, 250);
  });
  function loadTrash() {
    cachedGet('trash|', '/api/files/trash', 30000).then(function (data) {
      var allItems = data.items || [];
      var pageSize = trashPageSize();
      trashBucket = pageSize;
      var tpages = Math.max(1, Math.ceil(allItems.length / pageSize));
      if (state.trashPage > tpages - 1) state.trashPage = tpages - 1;
      if (state.trashPage < 0) state.trashPage = 0;
      var items = allItems.slice(state.trashPage * pageSize, (state.trashPage + 1) * pageSize);
      var trashPager = $('trashPager');
      if (trashPager) {
        trashPager.hidden = allItems.length <= pageSize;
        $('trashPageInfo').textContent = 'Page ' + (state.trashPage + 1) + ' of ' + tpages;
        $('trashPrevBtn').disabled = state.trashPage <= 0;
        $('trashNextBtn').disabled = state.trashPage >= tpages - 1;
      }
      var trashTotal = allItems.reduce(function (a, it) { return a + (it.size || 0); }, 0);
      $('trashSize').textContent = allItems.length ? ('Trash is using ' + fmtSize(trashTotal) + ' across ' + allItems.length + ' item(s) shown.') : '';
      state.trashSelected.clear();
      var trashBar = $('trashBulkBar');
      if (!allItems.length) {
        trashBar.hidden = true;
        $('trashList').innerHTML = '<div class="card"><p class="muted">Trash is empty.</p></div>';
        return;
      }
      var canRestore = has('files.restore'), canPurge = has('files.permanent_delete');
      trashBar.hidden = !(canRestore || canPurge);
      $('trashDeleteAllBtn').disabled = true;
      $('trashRestoreBtn').disabled = true;
      $('trashRestoreBtn').hidden = !canRestore;
      $('trashDeleteAllBtn').hidden = !canPurge;
      $('trashSelectedCount').textContent = '';
      $('trashSelectAll').checked = false;
      $('trashList').innerHTML = '<div class="trash-items">' +
        items.map(function (it) {
          return '<article class="card trash-item" data-trash-id="' + esc(it.id) + '">' +
            ((canRestore||canPurge) ? '<label class="trash-select"><input type="checkbox" data-trash-select="' + esc(it.id) + '" aria-label="Select ' + esc(it.name) + '"></label>' : '') +
            '<div class="trash-main"><strong>' + esc(it.name) + '</strong>' +
            '<span class="muted small">' + esc(it.originalPath) + ' · ' + esc(it.owner) + ' · ' + fmtSize(it.size) + ' · ' + esc(fmtDate(it.trashedAt)) + '</span></div></article>';
        }).join('') + '</div>';
      $('trashList').querySelectorAll('[data-trash-select]').forEach(function (cb) {
        cb.addEventListener('change', function () {
          if (cb.checked) state.trashSelected.add(cb.dataset.trashSelect); else state.trashSelected.delete(cb.dataset.trashSelect);
          updateTrashBulk(items.length);
        });
      });
    }).catch(function (e) { toast(e.message, true); });
  }

  /* ---------------- profile / password ---------------- */
  function validPassword(p) {
    if (p.length < 6) return 'Password must be at least 6 characters.';
    if (!/^[A-Za-z0-9!@#$%^&*]+$/.test(p)) return 'Password may only contain letters, numbers, and !@#$%^&*.';
    if (!/\d/.test(p)) return 'Password must contain at least one number.';
    if (!/[!@#$%^&*]/.test(p)) return 'Password must contain at least one special character (!@#$%^&*).';
    return '';
  }
  document.querySelectorAll('.pw-toggle').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var input = document.getElementById(btn.dataset.pwTarget);
      if (!input) return;
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'Hide' : 'Show';
      btn.setAttribute('aria-pressed', show ? 'true' : 'false');
      btn.setAttribute('aria-label', (show ? 'Hide' : 'Show') + ' password: ' + input.id);
    });
  });

  $('changePwForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = $('cpError');
    err.classList.add('hidden');
    var cur = $('cpCurrent').value, nw = $('cpNew').value, cf = $('cpConfirm').value;
    var msg = validPassword(nw);
    if (msg) { err.textContent = msg; err.classList.remove('hidden'); return; }
    if (nw !== cf) { err.textContent = 'New passwords do not match.'; err.classList.remove('hidden'); return; }
    apiJSON('/api/auth/change-password', 'POST', { currentPassword: cur, newPassword: nw })
      .then(function () {
        e.target.reset();
        state.me.mustChangePassword = false;
        toast('Password changed');
        showView('portal');
      })
      .catch(function (ex) { err.textContent = ex.message; err.classList.remove('hidden'); });
  });

  /* ---------------- admin ---------------- */
  function showAdminTab(tab) {
    state.adminTab = tab;
    ['users', 'roles', 'audit', 'notif'].forEach(function (t) {
      $('tab-' + t).hidden = t !== tab;
    });
    document.querySelectorAll('#view-admin .tab-btn').forEach(function (b) {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    loadAdminTab(tab);
  }
  document.querySelectorAll('#view-admin .tab-btn').forEach(function (b) {
    b.addEventListener('click', function () { showAdminTab(b.dataset.tab); });
  });
  function loadAdminTab(tab) {
    if (tab === 'users' && has('users.manage')) loadUsers();
    if (tab === 'roles' && has('roles.manage')) loadRoles();
    if (tab === 'audit' && has('audit.view')) loadAudit();
    if (tab === 'notif' && has('notifications.manage')) loadAdminNotifs();
  }
  $('tabUsersBtn').hidden = !has('users.manage');
  $('tabRolesBtn').hidden = !has('roles.manage');
  $('tabAuditBtn').hidden = !has('audit.view');

  $('createUserForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var pwErr = validPassword($('newPassword').value);
    if (pwErr) { toast(pwErr, true); return; }
    apiJSON('/api/admin/users', 'POST', {
      username: $('newUsername').value.trim(),
      password: $('newPassword').value,
      role: $('newRole').value,
      quotaMB: parseInt($('newQuota').value || '0', 10) || 0
    }).then(function () {
      toast('User created — they must change the password at first sign-in');
      e.target.reset();
      loadUsers();
    }).catch(function (ex) { toast(ex.message, true); });
  });


  /* Row action dropdown (admin users): one shared fixed-position menu,
     anchored to the clicked \u22ef button; opens downward where there is
     space, upward near the bottom. */
  function closeUserActionMenu() {
    var m = $('userActionMenu');
    if (m) m.hidden = true;
    if (closeUserActionMenu._btn) {
      closeUserActionMenu._btn.setAttribute('aria-expanded', 'false');
      closeUserActionMenu._btn = null;
    }
  }
  document.addEventListener('click', function (e) {
    var m = $('userActionMenu');
    if (m && !m.hidden && !m.contains(e.target) && !(e.target.closest && e.target.closest('[data-menu-for]'))) closeUserActionMenu();
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeUserActionMenu(); });
  window.addEventListener('scroll', function () {
    if (Date.now() - (closeUserActionMenu._at || 0) < 400) return;
    if (window.scrollY === (closeUserActionMenu._scrollY || 0)) return;
    closeUserActionMenu();
  }, true);

  function runUserAction(act, target, isDisabled) {
    if (act === 'perms') {
      var u = (state.usersList || []).filter(function (x) { return x.username === target; })[0];
      if (u) openPermModal(u);
    } else if (act === 'toggle') {
      var disable = !isDisabled;
      apiJSON('/api/admin/users/' + encodeURIComponent(target), 'PUT', { disabled: disable })
        .then(function () { toast(target + (disable ? ' disabled' : ' enabled')); loadUsers(); })
        .catch(function (e) { toast(e.message, true); });
    } else if (act === 'reset') {
      openActionModal({
        title: 'Reset password \u2014 ' + target, confirmLabel: 'Reset password',
        build: function (body) {
          body.innerHTML = '<p class="muted small">They must change it at next sign-in; existing sessions are signed out.</p>' +
            '<label class="field"><span>New temporary password</span><span class="pw-row"><input type="password" id="actionPw" autocomplete="new-password" required><button type="button" class="btn small-btn" id="actionPwToggle" aria-pressed="false" aria-label="Show password">Show</button></span></label>' +
            '<p class="muted small">At least 6 characters, with a number and one of !@#$%^&amp;*.</p>';
          body.querySelector('#actionPwToggle').addEventListener('click', function () {
            var input = body.querySelector('#actionPw');
            var show = input.type === 'password';
            input.type = show ? 'text' : 'password';
            this.textContent = show ? 'Hide' : 'Show';
            this.setAttribute('aria-pressed', show ? 'true' : 'false');
            this.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
          });
        },
        onConfirm: function (body) {
          var pw = body.querySelector('#actionPw').value;
          var v = validPassword(pw);
          if (v) { setActionError(v); return false; }
          apiJSON('/api/admin/users/' + encodeURIComponent(target) + '/reset-password', 'POST', { password: pw })
            .then(function () { toast('Password reset for ' + target); loadUsers(); })
            .catch(function (e) { toast(e.message, true); });
        }
      });
    } else if (act === 'delete') {
      confirmAction('Delete user ' + target + '?', 'Their personal files are kept in an orphaned folder for review \u2014 nothing is deleted with the account.', 'Delete user', true, function () {
        api('/api/admin/users/' + encodeURIComponent(target), { method: 'DELETE' })
          .then(function () { toast('User deleted'); loadUsers(); })
          .catch(function (e) { toast(e.message, true); });
      });
    }
  }

  function openUserActionMenu(btn) {
    var menu = $('userActionMenu');
    if (!menu) return;
    var target = btn.dataset.menuFor;
    var isDisabled = btn.dataset.disabled === '1';
    menu.innerHTML =
      '<button type="button" data-action="perms">Permissions</button>' +
      '<button type="button" data-action="reset">Reset password</button>' +
      (target === state.me.username ? '' : '<button type="button" data-action="toggle">' + (isDisabled ? 'Enable' : 'Disable') + '</button>') +
      '<button type="button" class="menu-danger" data-action="delete">Delete</button>';
    menu.hidden = false;
    menu.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        var act = b.dataset.action;
        closeUserActionMenu();
        runUserAction(act, target, isDisabled);
      });
    });
    closeUserActionMenu._btn = btn;
    closeUserActionMenu._at = Date.now();
    closeUserActionMenu._scrollY = window.scrollY;
    btn.setAttribute('aria-expanded', 'true');
    var r = btn.getBoundingClientRect();
    menu.style.left = '0px';
    menu.style.top = '0px';
    var left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8));
    var above = r.bottom + menu.offsetHeight + 8 > window.innerHeight;
    menu.style.left = left + 'px';
    menu.style.top = (above ? Math.max(8, r.top - menu.offsetHeight - 6) : r.bottom + 6) + 'px';
  }

  function loadUsers() {
    cachedGet('users|', '/api/admin/users', 30000).then(function (data) {
      state.allPerms = data.permissions || [];
      state.usersList = data.users || [];
      var roles = data.roles || ['admin', 'owner', 'family'];
      if (state.usersPage == null) state.usersPage = 0;
      var perPage = 5;
      var pages = Math.max(1, Math.ceil(state.usersList.length / perPage));
      if (state.usersPage > pages - 1) state.usersPage = pages - 1;
      if (state.usersPage < 0) state.usersPage = 0;
      var pageUsers = state.usersList.slice(state.usersPage * perPage, state.usersPage * perPage + perPage);
      $('usersTbody').innerHTML = pageUsers.map(function (u) {
        var roleOpts = roles.map(function (r) {
          return '<option value="' + esc(r) + '"' + (r === u.role ? ' selected' : '') + '>' + esc(r) + '</option>';
        }).join('');
        var isAdminRow = u.role === 'admin';
        var statusIcon = u.disabled
          ? '<span class="status-icon off" title="Disabled" aria-label="Disabled">\u2717</span>'
          : '<span class="status-icon on" title="Active" aria-label="Active">\u2713</span>';
        return '<tr>' +
          '<td><strong>' + esc(u.username) + '</strong>' + (u.mustChangePassword ? ' <span class="muted small">(must change password)</span>' : '') + '</td>' +
          '<td>' + (isAdminRow ? '<span class="superuser-badge">Super-user</span>' : '<select data-role-for="' + esc(u.username) + '">' + roleOpts + '</select>') + statusIcon + '</td>' +
          '<td>' + esc(fmtDate(u.lastLoginAt)) + '</td>' +
          '<td>' + (u.quotaMB ? fmtSize(u.quotaMB * 1024 * 1024) : '\u2014') + '</td>' +
          '<td>' + (isAdminRow
            ? '<span class="muted small">Super-user</span>'
            : '<div class="row-actions user-row-actions">' +
              '<button type="button" class="btn small-btn" data-menu-for="' + esc(u.username) + '" data-disabled="' + (u.disabled ? '1' : '0') + '" aria-haspopup="menu" aria-expanded="false" aria-label="Actions for ' + esc(u.username) + '">\u22ef</button>' +
              '</div>') + '</td></tr>';
      }).join('') || '<tr><td colspan="5" class="muted">No users.</td></tr>';
      var lbl = $('usersPageLabel');
      if (lbl) lbl.textContent = state.usersList.length ? ('Page ' + (state.usersPage + 1) + ' of ' + pages) : '';
      var pvb = $('usersPrevBtn'), nxb = $('usersNextBtn');
      if (pvb) pvb.disabled = state.usersPage <= 0;
      if (nxb) nxb.disabled = state.usersPage >= pages - 1;

      $('usersTbody').querySelectorAll('[data-menu-for]').forEach(function (btn) {
        btn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          if (closeUserActionMenu._btn === btn && !$('userActionMenu').hidden) { closeUserActionMenu(); return; }
          openUserActionMenu(btn);
        });
      });
      $('usersTbody').querySelectorAll('[data-role-for]').forEach(function (sel) {
        sel.addEventListener('change', function () {
          apiJSON('/api/admin/users/' + encodeURIComponent(sel.dataset.roleFor), 'PUT', { role: sel.value })
            .then(function () { toast('Role updated for ' + sel.dataset.roleFor); loadUsers(); })
            .catch(function (e) { toast(e.message, true); loadUsers(); });
        });
      });
    }).catch(function (e) { toast(e.message, true); });
  }
  var upPrev = $('usersPrevBtn');
  if (upPrev) upPrev.addEventListener('click', function () { if (state.usersPage > 0) { state.usersPage--; loadUsers(); } });
  var upNext = $('usersNextBtn');
  if (upNext) upNext.addEventListener('click', function () { state.usersPage++; loadUsers(); });

  var PERM_LABELS = {
    'files.browse': 'Browse folders & file lists',
    'files.download': 'Download files',
    'files.upload': 'Upload files',
    'files.create_folder': 'Create folders',
    'files.rename': 'Rename files & folders',
    'files.move': 'Move files & folders',
    'files.delete': 'Move files to trash',
    'files.restore': 'Restore from trash',
    'files.permanent_delete': 'Permanently delete (empty trash)',
    'files.pin': 'Pin favorites',
    'files.view_others_personal': 'See other members\u2019 personal folders (read-only)',
    'links.manage': 'Add/edit/delete portal links',
    'users.manage': 'Create & manage user accounts',
    'roles.manage': 'Edit role permissions',
    'audit.view': 'View the audit log',
    'settings.manage': 'Manage Wi-Fi sharing settings',
    'notes.read': 'Read notes (personal + shared)',
    'notes.write': 'Create/edit shared notes',
    'notifications.read': 'See broadcast notifications',
    'notifications.manage': 'Send broadcast notifications'
  };
  function permLabel(p) { return PERM_LABELS[p] || ''; }

    function loadRoles() {
    cachedGet('roles|', '/api/admin/roles', 30000).then(function (data) {
      state.rolesData = data;
      state.allPerms = data.permissions || state.allPerms;
      var names = data.roleNames || ['admin', 'owner', 'family'];
      var perms = state.allPerms;
      var html = '<table><thead><tr><th>Permission</th>' + names.map(function (n) {
        return '<th>' + esc(n) + '</th>';
      }).join('') + '</tr></thead><tbody>';
      perms.forEach(function (p) {
        html += '<tr class="perm-main-row"><td class="perm-name-cell" data-perm-toggle="' + esc(p) + '">' + esc(p) + '<div class="muted small">' + esc(permLabel(p)) + '</div></td>' + names.map(function (n) {
          var def = data.roles[n] || { permissions: [] };
          var on = (def.permissions || []).indexOf(p) >= 0;
          return '<td><label class="matrix-check"><input type="checkbox" data-role-perm="' + esc(n) + '" value="' + esc(p) + '"' + (on ? ' checked' : '') + ' aria-label="' + esc(p) + ' for ' + esc(n) + '"></label></td>';
        }).join('') + '</tr>';
        html += '<tr class="perm-detail-row" hidden><td colspan="' + (names.length + 1) + '"><div class="perm-detail">' + names.map(function (n) {
          var def = data.roles[n] || { permissions: [] };
          var on = (def.permissions || []).indexOf(p) >= 0;
          return '<label class="perm-detail-item"><span>' + esc(n) + '</span><input type="checkbox" class="perm-detail-input" data-role-perm="' + esc(n) + '" data-perm="' + esc(p) + '" value="' + esc(p) + '"' + (on ? ' checked' : '') + ' aria-label="' + esc(p) + ' for ' + esc(n) + '"></label>';
        }).join('') + '</div></td></tr>';
      });
      html += '</tbody></table>';
      $('rolesMatrix').innerHTML = html;
    }).catch(function (e) { toast(e.message, true); });
  }
  var rolesMatrixEl = $('rolesMatrix');
  if (rolesMatrixEl && !rolesMatrixEl.dataset.bound) {
    rolesMatrixEl.dataset.bound = '1';
    rolesMatrixEl.addEventListener('click', function (e) {
      var cell = e.target.closest ? e.target.closest('.perm-name-cell') : null;
      if (!cell) return;
      var row = cell.closest('tr');
      var detail = row && row.nextElementSibling;
      if (detail && detail.classList.contains('perm-detail-row')) {
        var open = detail.hidden;
        detail.hidden = !open;
        detail.setAttribute('data-open', open ? '1' : '0');
        if (open) {
          detail.querySelectorAll('.perm-detail-input').forEach(function (di) {
            var main = document.querySelector('input[data-role-perm="' + di.dataset.rolePerm + '"][value="' + di.dataset.perm + '"]:not(.perm-detail-input)');
            if (main) di.checked = main.checked;
          });
        }
      }
    });
    rolesMatrixEl.addEventListener('change', function (e) {
      var di = e.target;
      if (!di.classList || !di.classList.contains('perm-detail-input')) return;
      var main = document.querySelector('input[data-role-perm="' + di.dataset.rolePerm + '"][value="' + di.dataset.perm + '"]:not(.perm-detail-input)');
      if (main) main.checked = di.checked;
    });
  }
  $('saveRolesBtn').addEventListener('click', function () {
    if (!state.rolesData) return;
    var roles = {};
    (state.rolesData.roleNames || ['admin', 'owner', 'family']).forEach(function (n) {
      roles[n] = {
        label: (state.rolesData.roles[n] || {}).label || n,
        permissions: Array.prototype.slice.call(document.querySelectorAll('input[data-role-perm="' + n + '"]:not(.perm-detail-input):checked')).map(function (i) { return i.value; })
      };
    });
    apiJSON('/api/admin/roles', 'PUT', { roles: roles })
      .then(function () { toast('Permissions saved'); if (state.rolesData) state.rolesData.roles = roles; })
      .catch(function (e) { toast(e.message, true); loadRoles(); });
  });
  $('resetRolesBtn').addEventListener('click', function () {
    confirmAction('Reset role permissions?', 'All role permission bundles return to the defaults (admin = everything, owner = file management without permanent delete, family = browse/download).', 'Reset to defaults', false, function () {
      api('/api/admin/roles/reset', { method: 'POST' })
        .then(function () { toast('Roles reset to defaults'); loadRoles(); })
        .catch(function (e) { toast(e.message, true); });
    });
  });

  state.auditAdminPage = 0;
  function renderAuditPage() {
    var all = state.auditAdminEntries || [];
    var perPage = 15;
    var pages = Math.max(1, Math.ceil(all.length / perPage));
    if (state.auditAdminPage > pages - 1) state.auditAdminPage = pages - 1;
    if (state.auditAdminPage < 0) state.auditAdminPage = 0;
    var start = state.auditAdminPage * perPage;
    $('auditTbody').innerHTML = all.slice(start, start + perPage).map(function (e) {
      return '<tr><td>' + esc(fmtDate(e.ts)) + '</td><td>' + esc(e.actor) + '</td><td>' + esc(e.action) + '</td><td>' + esc(e.target) + '</td><td>' + esc(e.detail || '') + '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="muted">No audit entries.</td></tr>';
    var lbl = $('auditPageLabel');
    if (lbl) lbl.innerHTML = all.length ? ('Page ' + (state.auditAdminPage + 1) + ' of ' + pages + '<span class="pager-sub">' + all.length + ' entries</span>') : '';
    var pv = $('auditPrevBtn'), nx = $('auditNextBtn');
    if (pv) pv.disabled = state.auditAdminPage <= 0;
    if (nx) nx.disabled = state.auditAdminPage >= pages - 1;
  }
  function loadAudit(force) {
    var q = $('auditQ').value.trim();
    state.auditAdminPage = 0;
    var auditUrl = '/api/admin/audit' + (q ? '?q=' + encodeURIComponent(q) : '');
    cachedGet('audit|' + q, auditUrl, 15000, force).then(function (data) {
      state.auditAdminEntries = data.entries || [];
      renderAuditPage();
    }).catch(function (e) { toast(e.message, true); });
  }
  $('auditRefreshBtn').addEventListener('click', function () { loadAudit(true); });
  var apBn = $('auditPrevBtn'); if (apBn) apBn.addEventListener('click', function () { state.auditAdminPage = Math.max(0, state.auditAdminPage - 1); renderAuditPage(); });
  var apNx = $('auditNextBtn'); if (apNx) apNx.addEventListener('click', function () { state.auditAdminPage++; renderAuditPage(); });
  var auditTimer = null;
  $('auditQ').addEventListener('input', function () {
    clearTimeout(auditTimer);
    auditTimer = setTimeout(loadAudit, 300);
  });

  /* ---------------- init ---------------- */
  api('/api/auth/me').then(function (data) {
    if (!data.authenticated) { loginRedirect(); return; }
    state.me = data.user;
    state.perms = new Set(data.user.permissions || []);
    $('chipUser').textContent = ''; // role-only chip (username hidden to save topbar space)
    $('chipRole').textContent = data.user.role;
    if (data.user.quotaMB) {
      var pq = $('profileQuota');
      pq.textContent = 'Personal quota: ' + fmtSize(data.user.quotaMB * 1024 * 1024);
      pq.classList.remove('hidden');
    }
    setNavHidden('admin', !(has('users.manage') || has('roles.manage') || has('audit.view') || has('notifications.manage')));
    setNavHidden('trash', !(has('files.delete') || has('files.restore') || has('files.permanent_delete')));
    setNavHidden('files', !has('files.browse'));
    setNavHidden('notes', !has('notes.read'));
    $('tabNotifBtn').hidden = !has('notifications.manage');
    if (has('notifications.read')) {
      setInterval(function () { if (!document.hidden) refreshBellAndBanner(); }, 30000);
    }
    /* Hard-refresh push: after a server deploy the UI version changes;
       poll it and force-reload this client onto the fresh shell/assets
       (cache-busted URL) instead of serving stale cached code. */
    if (window.__homeUiVersion) {
      var uiReloading = false;
      setInterval(function () {
        if (document.hidden || uiReloading || state.transferActive) return;
        api('/api/ui-version').then(function (data) {
          if (data && data.version && data.version !== window.__homeUiVersion) {
            uiReloading = true;
            try { localStorage.setItem('home-ui-version', data.version); } catch (e) {}
            window.location.replace('/?v=' + encodeURIComponent(data.version) + '&_=' + Date.now());
          }
        }).catch(function () { /* transient: retry next tick */ });
      }, 30000);
    }
    $('tabUsersBtn').hidden = !has('users.manage');
    $('tabRolesBtn').hidden = !has('roles.manage');
    $('tabAuditBtn').hidden = !has('audit.view');
    if (data.user.mustChangePassword) {
      showView('profile');
      toast('Welcome! Please set your own password to continue.', false);
    } else {
      var savedNav = loadNavSlice();
      if (savedNav && savedNav.view !== 'portal' && applyNavSlice(savedNav)) {
        showView(savedNav.view);
      } else {
        showView('portal');
      }
      maybeShowWhatsNew();
      checkWebAppUpdate(true);
    }
  }).catch(function () { loginRedirect(); });
})();
