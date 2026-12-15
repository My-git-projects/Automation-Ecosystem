/* Home Server frontend — React port of the former vanilla app.js.
   Same CSS design system (styles-day/night.css), same API contracts. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  api, apiJSON, setUnauthorizedHandler, fmtSize, fmtDate, fmtDuration, fmtRate,
  isImage, isVideo, iconFor, folderIconFor, contentUrl, thumbUrl, fmtUptime,
  type Entry, type UserInfo, type LinkItem, type NoteItem, type TrashItem, type AuditEntry,
} from './api';
import { svgIcon } from './icons';
import { Icon } from './Icon';
import { uploadOne, runUploadJobs, uploadControl, uploadUI, pauseUploads, resumeUploads, stopUploads,
  pendingSession, savePendingSession, clearPendingSession, createUploadSession, markSessionDone,
  adoptServerSession, uploadSummary, type UploadSessionInfo, type UploadJob } from './upload';

type ViewName = 'portal' | 'files' | 'notes' | 'trash' | 'admin' | 'profile';

const SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4 1.4M17.7 6.3l1.4 1.4"/></svg>';
const MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';

function usePerms(me: UserInfo | null) {
  return useCallback((p: string) => !!me?.permissions?.includes(p), [me]);
}

/* ---------------- shared UI atoms ---------------- */

export function Modal(props: {
  open: boolean; labelledBy?: string; onClose: () => void; children: React.ReactNode; wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!props.open) return;
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const focusable = () => Array.from(el?.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])') || []).filter((n) => n.offsetParent !== null);
    const f = focusable();
    (f[0] || el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); props.onClose(); }
      if (e.key === 'Tab') {
        const items = focusable();
        if (!items.length) return;
        const first = items[0]; const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('keydown', onKey, true); prev?.focus?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open]);
  if (!props.open) return null;
  return (
    <div className="modal-backdrop open" onMouseDown={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div className={'modal' + (props.wide ? ' wide' : '')} role="dialog" aria-modal="true" aria-labelledby={props.labelledBy} ref={ref} tabIndex={-1}>
        {props.children}
      </div>
    </div>
  );
}

export interface ToastMsg { id: number; text: string; error: boolean }
export function Toasts({ items }: { items: ToastMsg[] }) {
  return (
    <div aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={'toast show' + (t.error ? ' error' : '')} role={t.error ? 'alert' : 'status'}>{t.text}</div>
      ))}
    </div>
  );
}

/* ---------------- App ---------------- */

export default function App() {
  const [me, setMe] = useState<UserInfo | null>(null);
  const [view, setView] = useState<ViewName>('portal');
  const [path, setPath] = useState('');
  const [theme, setTheme] = useState<string>((window as any).__homeTheme || 'day');
  const [toasts, setToasts] = useState<ToastMsg[]>([]);
  const [unread, setUnread] = useState(0);
  const [banner, setBanner] = useState<any>(null);
  const [preview, setPreview] = useState<{ p: string; name: string } | null>(null);
  const [panelTick, setPanelTick] = useState(0);
  const [fileStatus, setFileStatus] = useState<string | null>(null);
  const [lotLine, setLotLine] = useState('');
  const viewRef = useRef<ViewName>('portal');
  viewRef.current = view;
  const has = usePerms(me);

  const toast = useCallback((msg: string, isError = false) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text: (/^[✓⚠!]/.test(msg) ? '' : (isError ? '⚠ ' : '✓ ')) + msg, error: isError }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3400);
  }, []);
  const [favSet, setFavSet] = useState<Set<string>>(new Set());
  const refreshFavs = useCallback(async () => {
    try {
      const d = await api<any>('/api/files/pinned');
      setFavSet(new Set((d.entries || []).map((e: Entry) => e.path)));
    } catch { /* noop */ }
  }, []);
  const toggleFav = useCallback(async (p: string) => {
    const pinned = !favSet.has(p);
    try {
      await apiJSON('/api/files/pin', 'POST', { path: p, pinned });
      setFavSet((prev) => { const n = new Set(prev); if (pinned) n.add(p); else n.delete(p); return n; });
      toast(pinned ? 'Added to favourites' : 'Removed from favourites');
    } catch (e: any) { toast(e.message, true); }
  }, [favSet, toast]);


  const applyTheme = useCallback((t: string, persist: boolean) => {
    document.documentElement.setAttribute('data-theme', t);
    const link = document.getElementById('themeStylesheet') as HTMLLinkElement | null;
    if (link) link.href = '/styles-' + t + '.css?v=' + (window as any).__homeUiVersion;
    if (persist) { try { localStorage.setItem('home-theme', t); } catch { /* noop */ } }
    (window as any).__homeTheme = t;
    setTheme(t);
  }, []);

  /* history navigation */
  const navObj = useCallback((v: ViewName, p: string) => ({ view: v, path: v === 'files' ? p : '' }), []);
  const pushNav = useCallback((v: ViewName, p: string) => {
    try {
      const o = navObj(v, p);
      if (JSON.stringify(history.state || {}) !== JSON.stringify(o)) history.pushState(o, '');
    } catch { /* noop */ }
  }, [navObj]);

  const showView = useCallback((v: ViewName, p?: string, fromPop = false) => {
    let target = v;
    const access: Record<ViewName, boolean> = {
      portal: true,
      files: has('files.browse'),
      notes: has('notes.read'),
      trash: has('files.delete') || has('files.restore') || has('files.permanent_delete'),
      admin: has('users.manage') || has('roles.manage') || has('audit.view') || has('notifications.manage'),
      profile: true,
    };
    if (!access[target]) { toast('You do not have access to that section.', true); target = 'portal'; }
    if (p != null) setPath(p);
    setView(target);
    if (!fromPop) pushNav(target, p ?? path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [has, toast, pushNav, path]);

  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      setPreview(null);
      const st = (e.state || { view: 'portal', path: '' }) as { view?: ViewName; path?: string };
      if (st.path != null) setPath(st.path || '');
      showView(st.view || 'portal', st.path ?? undefined, true);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* upload UI wiring */
  useEffect(() => {
    uploadUI.onLot = (t) => setLotLine(t);
    uploadUI.onFileStatus = (t) => setFileStatus(t);
    uploadUI.onPanel = () => setPanelTick((x) => x + 1);
    uploadUI.onIntimation = (t) => toast(t, false);
  }, []);

  const refreshBell = useCallback(async () => {
    if (!has('notifications.read')) return;
    try {
      const data = await api<any>('/api/notifications');
      const items = data.notifications || [];
      const unreadList = items.filter((n: any) => !n.read);
      setUnread(unreadList.length);
      const b = unreadList.find((n: any) => new Date(n.expiresAt || '2999-01-01').getTime() > Date.now());
      setBanner(b || null);
    } catch { /* transient */ }
  }, [has]);

  /* auth init */
  useEffect(() => {
    setUnauthorizedHandler(() => { window.location.href = '/login.html'; });
    (async () => {
      try {
        const data = await api<any>('/api/auth/me');
        if (!data.authenticated) { window.location.href = '/login.html'; return; }
        setMe(data.user);
        refreshFavs();
        try { history.replaceState(navObj('portal', ''), ''); } catch { /* noop */ }
        if (data.user.mustChangePassword) {
          setView('profile');
          toast('Welcome! Please set your own password to continue.');
        }
      } catch {
        window.location.href = '/login.html';
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* polls: bell 30s + ui-version 30s (skip when hidden / transferring for ui-version) */
  useEffect(() => {
    if (!me) return;
    const bellTimer = setInterval(() => { if (!document.hidden) refreshBell(); }, 30000);
    refreshBell();
    return () => clearInterval(bellTimer);
  }, [me, refreshBell]);

  useEffect(() => {
    if (!me) return;
    const base = (window as any).__homeUiVersion;
    if (!base) return;
    let reloading = false;
    const timer = setInterval(async () => {
      if (document.hidden || reloading || uploadControl.running) return;
      try {
        const data = await api<any>('/api/ui-version');
        if (data?.version && data.version !== base) {
          reloading = true;
          try { localStorage.setItem('home-ui-version', data.version); } catch { /* noop */ }
          window.location.replace('/?v=' + encodeURIComponent(data.version) + '&_=' + Date.now());
        }
      } catch { /* retry next tick */ }
    }, 30000);
    return () => clearInterval(timer);
  }, [me]);

  const logout = async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* noop */ }
    window.location.href = '/login.html';
  };

  const navItems: { view: ViewName; label: string; icon: string }[] = [
    { view: 'portal', label: 'Overview', icon: 'home2' },
    { view: 'files', label: 'Files', icon: 'folder' },
    { view: 'notes', label: 'Notepad', icon: 'doc' },
    { view: 'trash', label: 'Trash', icon: 'trash' },
    { view: 'admin', label: 'Admin', icon: 'gear' },
    { view: 'profile', label: 'Profile', icon: 'user' },
  ];
  const navVisible = (v: ViewName) => {
    if (v === 'files') return has('files.browse');
    if (v === 'notes') return has('notes.read');
    if (v === 'trash') return has('files.delete') || has('files.restore') || has('files.permanent_delete');
    if (v === 'admin') return has('users.manage') || has('roles.manage') || has('audit.view') || has('notifications.manage');
    return true;
  };

  if (!me) return <div className="muted" style={{ padding: 20 }}>Loading…</div>;

  return (
    <div>
      <header className="topbar">
        <div className="brand">
          <span className="mark" aria-hidden="true"><Icon name="home2" /></span>
          <span className="brand-text">Home Server</span>
        </div>
        <nav id="mainNav" className="nav" aria-label="Main">
          {navItems.filter((n) => navVisible(n.view)).map((n) => (
            <button key={n.view} type="button" data-view={n.view} className={view === n.view ? 'active' : ''}
              aria-current={view === n.view ? 'page' : undefined}
              onClick={() => showView(n.view)}>
              <Icon name={n.icon} />{n.label}
            </button>
          ))}
        </nav>
        <div className="topbar-utils">
          <span className="user-chip" id="userChip" title="Signed in">
            <span className="dot" />{me.username} <span className="muted small">{me.role}</span>
          </span>
          {has('notifications.read') && (
            <span className="bell-wrap">
              <button type="button" className="btn small-btn bell-btn" aria-label="Notifications"
                onClick={async () => {
                  try {
                    const data = await api<any>('/api/notifications');
                    const list = data.notifications || [];
                    if (list.length) {
                      const unreadIds = list.filter((n: any) => !n.read).map((n: any) => n.id);
                      toast(list.slice(0, 3).map((n: any) => n.title).join(' · ') || 'No notifications');
                      await apiJSON('/api/notifications/read-all', 'POST', {});
                      setUnread(0); setBanner(null);
                    } else toast('No notifications');
                  } catch (e: any) { toast(e.message, true); }
                }}>
                <Icon name="bell" />
                {unread > 0 && <span className="bell-badge">{unread}</span>}
              </button>
            </span>
          )}
          <button type="button" className="btn small-btn theme-toggle"
            aria-pressed={theme === 'night'} aria-label="Switch theme" title="Switch theme"
            onClick={() => applyTheme(theme === 'night' ? 'day' : 'night', true)}
            dangerouslySetInnerHTML={{ __html: theme === 'night' ? SUN : MOON }} />
          <button type="button" className="btn small-btn" onClick={logout}>Logout</button>
        </div>
      </header>

      <main>
        {banner && (
          <div className="card" role="status" style={{ marginBottom: '1rem' }}>
            <strong>{banner.title}</strong>
            {banner.body ? <div>{banner.body}</div> : null}
          </div>
        )}
        {view === 'portal' && <PortalPage me={me} has={has} toast={toast} gotoFiles={(p) => showView('files', p)} openPreview={(p, n) => setPreview({ p, name: n })} />}
        {view === 'files' && (
          <FilesPage me={me} has={has} toast={toast} path={path} setPath={(p: string) => setPath(p)}
            pushNav={(p: string) => pushNav('files', p)} openPreview={(p: string, n: string) => setPreview({ p, name: n })}
            fileStatus={fileStatus} lotLine={lotLine} panelTick={panelTick} setFileStatus={setFileStatus} setLotLine={setLotLine}
            favSet={favSet} onToggleFav={toggleFav} />
        )}
        {view === 'notes' && <NotesPage me={me} has={has} toast={toast} />}
        {view === 'trash' && <TrashPage has={has} toast={toast} />}
        {view === 'profile' && <ProfilePage me={me} toast={toast} onPasswordChanged={() => toast('Password changed')} />}
        {view === 'admin' && <AdminPage me={me} has={has} toast={toast} />}
      </main>

      <nav className="bottom-nav" aria-label="Primary mobile">
        {navItems.filter((n) => navVisible(n.view)).map((n) => (
          <button key={n.view} type="button" data-view={n.view} className={view === n.view ? 'active' : ''}
            aria-current={view === n.view ? 'page' : undefined}
            onClick={() => showView(n.view)}>
            <Icon name={n.icon} /><span>{n.label}</span>
          </button>
        ))}
      </nav>

      {preview && (
        <PreviewModal p={preview.p} name={preview.name} has={has} toast={toast} favSet={favSet} onToggleFav={toggleFav}
          onClose={() => setPreview(null)} onOpen={(p, n) => setPreview({ p, name: n })} />
      )}
      <Toasts items={toasts} />
    </div>
  );
}

/* ================= Portal ================= */

function PortalPage(props: {
  me: UserInfo; has: (p: string) => boolean; toast: (m: string, e?: boolean) => void;
  gotoFiles: (p: string) => void; openPreview: (p: string, n: string) => void;
}) {
  const { me, has, toast, gotoFiles, openPreview } = props;
  const [disk, setDisk] = useState<any>(null);
  const [stats, setStats] = useState<any>(null);
  const [sysVisible, setSysVisible] = useState(false);
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [auditPage, setAuditPage] = useState(0);
  const [eco, setEco] = useState<any>(null);
  const [links, setLinks] = useState<LinkItem[]>([]);
  const [favs, setFavs] = useState<Entry[]>([]);
  const [recent, setRecent] = useState<Entry[]>([]);
  const [editLink, setEditLink] = useState<LinkItem | null>(null);
  const canBrowse = has('files.browse');
  const canManageLinks = has('links.manage');

  const load = useCallback(async () => {
    try {
      const st = await api<any>('/api/status');
      setDisk(st.disk); setEco(st.ecosystem);
      setStats(st.stats || null);
      setSysVisible(!!st.sysVisibleToAll);
      if (has('audit.view')) {
        try { const a = await api<any>('/api/admin/audit'); setAuditEntries(a.entries || []); } catch { /* noop */ }
      }
      const l = await api<any>('/api/links');
      setLinks(l.links || []);
    } catch { /* noop */ }
    try {
      const pinned = await api<any>('/api/files/pinned');
      setFavs(pinned.entries || []); setRecent(pinned.recent || []);
    } catch { /* noop */ }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const t = setInterval(async () => {
      if (document.hidden) return;
      try {
        const st = await api<any>('/api/status');
        setStats(st.stats || null);
        if (has('audit.view')) {
          const a = await api<any>('/api/admin/audit');
          setAuditEntries(a.entries || []);
        }
      } catch { /* transient */ }
    }, 2000);
    return () => clearInterval(t);
  }, [has]);

  const ecoLink = links.find((l) => l.kind === 'ecosystem');
  const others = links.filter((l) => l.kind !== 'ecosystem' && (l.visibility !== 'admin' || has('settings.manage')));
  const ecoHidden = !ecoLink || (ecoLink.visibility === 'admin' && !has('settings.manage'));
  const hr = new Date().getHours();
  const greet = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';

  const areas = [
    { name: 'photos', label: 'Photos', icon: 'image', cls: 'ic-photo', desc: 'Family photos' },
    { name: 'videos', label: 'Videos', icon: 'video', cls: 'ic-video', desc: 'Family videos' },
    { name: 'docs', label: 'Documents', icon: 'doc', cls: 'ic-doc', desc: 'Documents & PDFs' },
    { name: 'shared', label: 'Shared', icon: 'users', cls: 'ic-shared', desc: 'Shared with everyone' },
    { name: 'personal/' + me.username, label: 'My Personal', icon: 'lock', cls: 'ic-lock', desc: 'Only you (and admins)' },
  ];

  const saveLink = async (body: any) => {
    try {
      if (editLink?.id) await apiJSON('/api/links/' + encodeURIComponent(editLink.id), 'PUT', body);
      else await apiJSON('/api/links', 'POST', body);
      toast('Link saved'); setEditLink(null); load();
    } catch (e: any) { toast(e.message, true); }
  };

  return (
    <section id="view-portal">
      <h1>{greet}, {me.username}.</h1>
      <div className="portal-top">
        <div id="ecoArea">
          {!ecoHidden && ecoLink && (
            <div className="eco-wrap">
              <a className="eco-tile" href={(ecoLink.url || '').replace(/\/+$/, '') + '/login.html'} target="_blank" rel="noopener">
                <span className="eco-head"><span className="eco-icon" dangerouslySetInnerHTML={{ __html: svgIcon('flask') }} /><h3>Automation Ecosystem</h3></span>
                <span className="eco-text">
                  <span className="eco-status-line"><span className={'status-dot' + (eco?.online ? ' on' : '')} />{eco?.online ? 'Command Center is online' : 'Command Center is offline — start it on the main PC'}</span>
                  <p>Run tests on the main PC → opens its sign-in page</p>
                </span>
              </a>
              {canManageLinks && <button type="button" className="btn small-btn eco-edit-btn" aria-label="Edit Automation Ecosystem tile" onClick={() => setEditLink({ ...ecoLink })}>Edit</button>}
            </div>
          )}
        </div>
        {canBrowse && (
          <div className="card storage-card" id="storageCard">
            <h3>Storage</h3>
            <div className={'progress' + (disk?.known && disk.percent >= 85 ? ' warn' : '')}>
              <div id="diskBar" style={{ width: (disk?.known ? disk.percent : 0) + '%' }} />
            </div>
            <p className="disk-text">
              {disk?.known
                ? fmtSize(disk.usedBytes) + ' used of ' + fmtSize(disk.totalBytes) + ' (' + disk.percent + '%) · ' + fmtSize(disk.freeBytes) + ' free' + (disk.percent >= 85 ? ' — space is running low!' : '')
                : 'Disk usage unavailable.'}
            </p>
          </div>
        )}
      </div>

      {(has('settings.manage') || sysVisible) && canBrowse && (
        <div id="sysSection" className="sys-grid" style={{ marginTop: '1rem' }}>
          <div className="card" id="sysCard">
            <h3>Server</h3>
            {has('settings.manage') && (
              <label className="fav-switch">
                <input type="checkbox" checked={sysVisible} aria-label="Show server card to everyone"
                  onChange={async (e) => {
                    const v = e.target.checked;
                    try {
                      const r = await apiJSON<any>('/api/settings/sys-visibility', 'PUT', { visibleToAll: v });
                      setSysVisible(!!r.visibleToAll);
                      toast(v ? 'Server card visible to everyone' : 'Server card is admin-only again');
                    } catch (err: any) { toast(err.message, true); }
                  }} />
                <span>Show to everyone</span>
              </label>
            )}
            <div id="sysStatsList">
              {[
                ['RAM', stats?.ramTotalBytes ? fmtSize(stats.ramUsedBytes) + ' / ' + fmtSize(stats.ramTotalBytes) : 'Unavailable'],
                ['CPU', stats ? Math.round((stats.cpuPercent || 0) * 10) / 10 + '%' : '—'],
                ['Network', '\u2193 ' + (stats ? Math.round((stats.netRxMbps || 0) * 10) / 10 : 0) + ' Mbps \u00b7 \u2191 ' + (stats ? Math.round((stats.netTxMbps || 0) * 10) / 10 : 0) + ' Mbps'],
                ['Uptime', stats ? fmtUptime(stats.uptimeSec) : '—'],
              ].map(([k, v]) => (
                <div key={k} className="sys-row"><span>{k}</span><strong>{v}</strong></div>
              ))}
            </div>
          </div>
          {has('audit.view') && (
            <div className="card" id="sysLogCard">
              <h3>Recent activity</h3>
              <div id="sysLogList">
                {auditEntries.slice(auditPage * 5, auditPage * 5 + 5).map((e2, i) => (
                  <div key={i} className="sys-log-row">
                    <span className="muted small">{fmtDate(e2.ts)}</span>
                    <strong>{e2.action}</strong>
                    <span>{e2.actor} \u00b7 {e2.target}{e2.detail ? ' \u00b7 ' + e2.detail : ''}</span>
                  </div>
                ))}
                {!auditEntries.length && <p className="muted small">No activity yet.</p>}
              </div>
              {auditEntries.length > 5 && (
                <div className="sys-pager">
                  <button type="button" className="btn small-btn" disabled={auditPage <= 0} onClick={() => setAuditPage(auditPage - 1)}>Prev</button>
                  <span className="muted small">Page {auditPage + 1} of {Math.ceil(auditEntries.length / 5)}</span>
                  <button type="button" className="btn small-btn" disabled={auditPage >= Math.ceil(auditEntries.length / 5) - 1} onClick={() => setAuditPage(auditPage + 1)}>Next</button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {canBrowse && (
        <>
          <div id="browseWrap">
            <h2>Browse Cards</h2>
            <div className="grid areas" id="areaGrid">
              {areas.map((a) => (
                <div key={a.name} className="card tile area-card" tabIndex={0} role="button" aria-label={'Open ' + a.label}
                  onClick={() => gotoFiles(a.name)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); gotoFiles(a.name); } }}>
                  <span className={'area-icon ' + a.cls} dangerouslySetInnerHTML={{ __html: svgIcon(a.icon) }} />
                  <h3>{a.label}</h3><p>{a.desc}</p>
                </div>
              ))}
            </div>
          </div>
          <div className="portal-cols">
            <div id="shelvesCol">
              <h2>Favorites</h2>
              <Shelf entries={favs} empty="Nothing pinned yet — pin photos from Files." onOpen={openPreview} />
              <h2>Recently Viewed</h2>
              <Shelf entries={recent} empty="Nothing viewed yet." onOpen={openPreview} />
            </div>
            <div>
              <h2>Our Apps &amp; Links</h2>
              <div className="grid link-tiles" id="linkGrid">
                {others.map((l) => (
                  <a key={l.id} className="card tile link-tile" href={l.url} target="_blank" rel="noopener">
                    <span className="link-emoji">{l.emoji ? l.emoji : <span dangerouslySetInnerHTML={{ __html: svgIcon('link') }} />}</span>
                    <h3>{l.name}</h3>
                    {l.desc ? <p>{l.desc}</p> : null}
                  </a>
                ))}
              </div>
              {canManageLinks && (
                <div style={{ marginTop: '0.6rem' }}>
                  <button type="button" className="btn small-btn" onClick={() => setEditLink({ id: '', name: '', url: '', kind: 'link', visibility: 'all' } as LinkItem)}>Add link</button>
                </div>
              )}
            </div>
          </div>
        </>
      )}
      {editLink && <LinkEditor link={editLink} onClose={() => setEditLink(null)} onSave={saveLink} />}
    </section>
  );
}

function Shelf({ entries, empty, onOpen }: { entries: Entry[]; empty: string; onOpen: (p: string, n: string) => void }) {
  if (!entries.length) return <p className="muted small">{empty}</p>;
  return (
    <div className="shelf">
      {entries.map((e) => (
        <button key={e.path} type="button" className="shelf-item" onClick={() => onOpen(e.path, e.name)}>
          {e.type === 'dir'
            ? <span dangerouslySetInnerHTML={{ __html: svgIcon('folder', 'ic-shared') }} />
            : isImage(e.name) ? <img src={thumbUrl(e.path)} alt="" loading="lazy" /> : <span dangerouslySetInnerHTML={{ __html: iconFor(e.name) }} />}
          <span>{e.name}</span>
        </button>
      ))}
    </div>
  );
}

function LinkEditor({ link, onClose, onSave }: { link: LinkItem; onClose: () => void; onSave: (b: any) => void }) {
  const [name, setName] = useState(link.name || '');
  const [url, setUrl] = useState(link.url || '');
  const [emoji, setEmoji] = useState(link.emoji || '🔗');
  const [kind, setKind] = useState(link.kind || 'link');
  const [visibility, setVisibility] = useState(link.visibility || 'all');
  const [desc, setDesc] = useState(link.desc || '');
  const [err, setErr] = useState('');
  return (
    <Modal open onClose={onClose} labelledBy="linkEditTitle">
      <div className="modal-head">
        <strong id="linkEditTitle">{link.id ? 'Edit link' : 'Add link'}</strong>
        <button type="button" className="btn small-btn" onClick={onClose}>Close</button>
      </div>
      <form onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim() || !url.trim()) { setErr('Name and URL are required.'); return; }
        onSave({ name: name.trim(), url: url.trim(), emoji: emoji.trim(), kind, visibility, desc: desc.trim() });
      }}>
        <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} /></label>
        <label className="field"><span>URL</span><input value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="http://192.168.1.x:3000" /></label>
        <label className="field"><span>Emoji</span><input value={emoji} onChange={(e) => setEmoji(e.target.value)} maxLength={4} /></label>
        <label className="field"><span>Kind</span>
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="link">Link</option>
            <option value="ecosystem">Automation Ecosystem</option>
          </select>
        </label>
        <label className="field"><span>Who can see it</span>
          <select value={visibility} onChange={(e) => setVisibility(e.target.value)}>
            <option value="all">Everyone</option>
            <option value="admin">Admins only</option>
          </select>
        </label>
        <label className="field"><span>Description</span><input value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={140} /></label>
        {err && <p className="muted small" role="alert" style={{ color: 'var(--rose)' }}>{err}</p>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary">Save link</button>
        </div>
      </form>
    </Modal>
  );
}

/* ================= Files ================= */

function FilesPage(props: {
  me: UserInfo; has: (p: string) => boolean; toast: (m: string, e?: boolean) => void;
  path: string; setPath: (p: string) => void; pushNav: (p: string) => void;
  openPreview: (p: string, n: string) => void;
  fileStatus: string | null; lotLine: string; panelTick: number;
  favSet: Set<string>; onToggleFav: (p: string) => void;
  setFileStatus: (s: string | null) => void; setLotLine: (s: string) => void;
}) {
  const { me, has, toast, path, setPath, pushNav, openPreview: openPreviewProp, fileStatus, lotLine, panelTick, favSet, onToggleFav } = props;
  const openPreview = (p: string, n: string) => {
    const list = entries.filter((e) => {
      if (e.type === 'dir') return false;
      const ext = (e.name.split('.').pop() || '').toLowerCase();
      return isImage(e.name) || isVideo(e.name) || ext === 'pdf' || ['txt', 'md', 'json', 'log', 'csv', 'js', 'css', 'xml', 'yml', 'yaml'].indexOf(ext) >= 0;
    }).map((e) => ({ path: e.path, name: e.name }));
    try { sessionStorage.setItem('hs-preview-list', JSON.stringify(list)); } catch { /* noop */ }
    openPreviewProp(p, n);
  };
  const [entries, setEntries] = useState<Entry[]>([]);
  const [query, setQuery] = useState('');
  const [title, setTitle] = useState('Files');
  const [openMenuPath, setOpenMenuPath] = useState<string | null>(null);
  const [moveFor, setMoveFor] = useState<string[] | null>(null);
  const [confirm, setConfirm] = useState<{ msg: string; label: string; danger: boolean; run: () => void } | null>(null);
  const [folderName, setFolderName] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'tile' | 'list'>(() => {
    try { return localStorage.getItem('hs-files-view') === 'list' ? 'list' : 'tile'; } catch { return 'tile'; }
  });
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bandwidthBps, setBandwidthBps] = useState(0);
  const PAGE_SIZE = 15;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const searchTimer = useRef<any>(null);

  const load = useCallback(async (p: string, q = '') => {
    try {
      const url = '/api/files?path=' + encodeURIComponent(p) + (q ? '&q=' + encodeURIComponent(q) : '');
      const data = await api<any>(url);
      setEntries(data.entries || []);
      const last = p === '' ? 'Files' : (p.split('/').pop() || 'Files');
      setTitle(last + (q ? ' — ' + (data.entries || []).length + ' result(s)' : '') + (data.truncated ? ' (first 500 shown)' : ''));
      checkPendingOnMount();
    } catch (e: any) { toast(e.message, true); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => { load(path, query); }, [path]);
  useEffect(() => { setPage(0); setSelected(new Set()); }, [path, viewMode]);
  useEffect(() => {
    api<any>('/api/status').then((st) => {
      const bps = Math.max(st.stats?.netRxMbps || 0, st.stats?.netTxMbps || 0) * 1e6 / 8;
      if (bps > 0) setBandwidthBps(bps);
    }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const navTo = (p: string) => {
    setQuery('');
    const si = document.getElementById('fileSearch') as HTMLInputElement | null;
    if (si) si.value = '';
    setPath(p);
    pushNav(p);
    load(p, '');
  };

  const checkPendingOnMount = () => {
    // Adopt server sessions after refresh; panel state refreshes via uploadUI.onPanel elsewhere.
    adoptServerSession().then(() => { /* panel re-renders via tick from uploadUI */ });
  };

  const onFileInput = async (list: FileList | null) => {
    if (!list?.length) return;
    const files = Array.from(list);
    const jobs: UploadJob[] = files.map((f) => ({ file: f, dest: path, label: f.name }));
    const r = await runUploadJobs(jobs);
    if (r.failed) toast('Upload failed: ' + r.firstErr, true);
    else toast(files.length > 1 ? '✓ ' + r.ok + ' files uploaded successfully' : '✓ File uploaded successfully');
    props.setFileStatus(null); props.setLotLine('');
    load(path, query);
  };

  const onFolderInput = async (list: FileList | null) => {
    if (!list?.length) return;
    const files = Array.from(list);
    const items = files.map((f) => ({ file: f, rel: (f as any).webkitRelativePath || f.name }));
    await uploadFolderFiles(path, items, () => load(path, query));
  };

  const uploadFolderFiles = async (destPath: string, items: { file: File; rel: string }[], after?: () => void, existing?: any) => {
    const sess = existing || (await createUploadSession(destPath, items));
    const dirs = new Set<string>();
    items.forEach((it) => {
      const parts = it.rel.split('/');
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    });
    for (const d of [...dirs].sort((a, b) => a.length - b.length)) {
      try { await apiJSON('/api/files/folder', 'POST', { path: (destPath ? destPath.replace(/\/+$/, '') + '/' : '') + d }); } catch { /* exists */ }
    }
    const jobs: UploadJob[] = items.map((it) => {
      const relDir = it.rel.slice(0, it.rel.lastIndexOf('/'));
      const dest = relDir && relDir !== it.rel ? ((destPath ? destPath.replace(/\/+$/, '') + '/' : '') + relDir) : destPath;
      return { file: it.file, dest, label: it.rel, rel: it.rel };
    });
    const r = await runUploadJobs(jobs, { onFileDone: (j) => markSessionDone(sess, j.rel!) });
    if (sess && sess.done.length >= sess.items.length) clearPendingSession(sess);
    if (r.failed) toast('Folder upload: ' + r.ok + ' ok, ' + r.failed + ' failed: ' + r.firstErr, true);
    else toast('Folder uploaded: ' + r.ok + ' file(s)');
    props.setFileStatus(null); props.setLotLine('');
    if (after) after();
  };

  const createFolder = async () => {
    const name = (folderName || '').trim().replace(/^\/+|\/+$/g, '');
    if (!name || name.indexOf('/') >= 0) { toast('Enter a single folder name.', true); return; }
    const target = (path ? path.replace(/\/+$/, '') + '/' : '') + name;
    try { await apiJSON('/api/files/folder', 'POST', { path: target }); toast('Folder created'); setFolderName(null); load(path, query); }
    catch (e: any) { toast(e.message, true); }
  };

  const doRename = async (e: Entry) => {
    const next = window.prompt('New name:', e.name);
    if (!next || next === e.name) return;
    try {
      await apiJSON('/api/files/rename', 'POST', { path: e.path, name: next.trim() });
      toast('Renamed'); load(path, query);
    } catch (err: any) { toast(err.message, true); }
  };

  const doDelete = (e: Entry) => setConfirm({
    msg: 'Move ' + e.name + ' to trash?', label: 'Move to trash', danger: false,
    run: async () => {
      try { await apiJSON('/api/files/trash', 'POST', { paths: [e.path] }); toast('Moved to trash'); load(path, query); }
      catch (err: any) { toast(err.message, true); }
    },
  });

  const doPin = async (e: Entry) => { onToggleFav(e.path); };

  const onDrop = async (ev: React.DragEvent) => {
    ev.preventDefault();
    if (!has('files.upload')) return;
    const dt = ev.dataTransfer;
    const items: { file: File; rel: string }[] = [];
    const entries: any[] = [];
    if (dt.items?.length && (dt.items[0] as any).webkitGetAsEntry) {
      for (let i = 0; i < dt.items.length; i++) { const en = (dt.items[i] as any).webkitGetAsEntry(); if (en) entries.push(en); }
    }
    const walk = (entry: any, prefix: string): Promise<void> => new Promise((resolve) => {
      if (entry.isFile) entry.file((f: File) => { items.push({ file: f, rel: prefix + entry.name }); resolve(); }, () => resolve());
      else if (entry.isDirectory) {
        const reader = entry.createReader();
        const readAll = () => reader.readEntries(async (list: any[]) => {
          if (!list.length) { resolve(); return; }
          for (const ch of list) await walk(ch, prefix + entry.name + '/');
          readAll();
        }, () => resolve());
        readAll();
      } else resolve();
    });
    if (entries.length) { for (const en of entries) await walk(en, ''); }
    else Array.from(dt.files || []).forEach((f) => items.push({ file: f, rel: (f as any).webkitRelativePath || f.name }));
    if (items.length) await uploadFolderFiles(path, items, () => load(path, query));
  };

  const sessPending: UploadSessionInfo | null = pendingSession();
  const panelVisible = uploadControl.running || (sessPending?.id && has('files.upload'));
  const resumeDisabled = !(uploadControl.paused || (!uploadControl.running && sessPending));

  const onResumeClick = async () => {
    if (uploadControl.running && uploadControl.paused) { resumeUploads(); return; }
    const sess = pendingSession();
    if (!sess) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.setAttribute('webkitdirectory', '');
    input.multiple = true;
    input.onchange = async () => {
      const files = Array.from(input.files || []);
      const picked = new Map<string, File>();
      files.forEach((f) => {
        const rel = ((f as any).webkitRelativePath || f.name).replace(/\\/g, '/');
        picked.set(rel, f);
        const parts = rel.split('/');
        if (parts.length > 1) picked.set(parts.slice(1).join('/'), f);
      });
      const doneSet = new Set(sess.done || []);
      const remaining: { file: File; rel: string }[] = [];
      const missing: string[] = [];
      sess.items.forEach((it) => {
        if (doneSet.has(it.rel)) return;
        let f = picked.get(it.rel);
        if (!f) { for (const k of picked.keys()) if (k.endsWith(it.rel)) { f = picked.get(k); break; } }
        if (f && f.size === it.size) remaining.push({ file: f, rel: it.rel });
        else missing.push(it.rel);
      });
      if (!remaining.length) { toast('No matching files found in the selected folder (need the same folder as before).', true); return; }
      if (missing.length) toast('Resuming: ' + remaining.length + ' file(s) to go, ' + missing.length + ' not found in the selected folder.', true);
      await uploadFolderFiles(sess.dest, remaining, () => load(sess.dest, ''), sess);
    };
    input.click();
  };

  const isTopLevel = (p: string) => p === '' || p.indexOf('/') < 0 || /^personal\/[^/]+$/.test(p);
  const canSelectEntry = (e: Entry) => !isTopLevel(e.path) && (has('files.move') || has('files.delete') || has('files.download'));
  const selectable = entries.filter(canSelectEntry);
  const selCount = selectable.filter((e) => selected.has(e.path)).length;
  const pageCount = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageEntries = entries.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);
  const toggleSelect = (p: string, on: boolean) => setSelected((prev) => {
    const n = new Set(prev); if (on) n.add(p); else n.delete(p); return n;
  });
  const bulkDelete = () => {
    const paths = selectable.filter((e) => selected.has(e.path)).map((e) => e.path);
    if (!paths.length) return;
    setConfirm({
      msg: 'Move ' + paths.length + ' item(s) to trash?', label: 'Delete', danger: false,
      run: async () => {
        try {
          await apiJSON('/api/files/trash', 'POST', { paths });
          toast('Moved ' + paths.length + ' item(s) to trash');
          setSelected(new Set());
          load(path, query);
        } catch (err: any) { toast(err.message, true); }
      },
    });
  };
  const bulkDownload = async () => {
    const paths = selectable.filter((e) => selected.has(e.path)).map((e) => e.path);
    if (!paths.length) return;
    const wasRunning = uploadControl.running;
    uploadControl.running = true;
    try {
      const res = await fetch('/api/files/download-zip', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'X-Home-App': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths }),
      });
      if (res.status === 401) { window.location.href = '/login.html'; return; }
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error((d as any).error || ('Download failed (' + res.status + ')'));
      }
      let fname = 'download.zip';
      const m = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/);
      if (m) fname = m[1];
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = fname;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('Downloading ' + fname);
    } catch (e: any) { toast(e.message, true); }
    finally { if (!wasRunning) uploadControl.running = false; }
  };

  const crumbs = ((): { label: string; p: string }[] => {
    if (!path) return [{ label: 'Home', p: '' }];
    const parts = path.split('/').filter(Boolean);
    const out = [{ label: 'Home', p: '' }];
    let acc = '';
    parts.forEach((seg) => { acc = acc ? acc + '/' + seg : seg; out.push({ label: seg, p: acc }); });
    return out;
  })();

  return (
    <section id="view-files">
      <h1 id="filesTitle">{title}</h1>
      <div className="crumbs" id="crumbs">
        {crumbs.map((c, i) => (
          <React.Fragment key={c.p + i}>
            {i > 0 && <span className="crumb-sep"> / </span>}
            <button type="button" className="crumb" onClick={() => navTo(c.p)}>{c.label}</button>
          </React.Fragment>
        ))}
      </div>

      <div className="toolbar">
        <span className="grow">
          <input type="search" id="fileSearch" placeholder="Search in this folder…" aria-label="Search in this folder"
            value={query} onChange={(e) => {
              setQuery(e.target.value);
              clearTimeout(searchTimer.current);
              searchTimer.current = setTimeout(() => load(path, e.target.value.trim()), 300);
            }} />
        </span>
        <input type="file" id="uploadInput" ref={fileInputRef} multiple hidden onChange={(e) => { onFileInput(e.target.files); e.target.value = ''; }} />
        <input type="file" id="folderUploadInput" ref={folderInputRef} multiple hidden
          {...({ webkitdirectory: '' } as any)}
          onChange={(e) => { onFolderInput(e.target.files); e.target.value = ''; }} />
        {has('files.create_folder') && (
          <button type="button" className="btn" id="newFolderBtn" onClick={() => setFolderName('')}>
            <span dangerouslySetInnerHTML={{ __html: svgIcon('folder') }} />New folder
          </button>
        )}
        {has('files.upload') && has('files.create_folder') && (
          <button type="button" className="btn" id="uploadFolderBtn" onClick={() => folderInputRef.current?.click()}><span className="btn-icon-lg"><Icon name="upload" /></span>Upload folder</button>
        )}
        <button type="button" className="btn" id="viewToggleBtn" aria-label={viewMode === 'tile' ? 'Switch to list view' : 'Switch to tiled view'} title={viewMode === 'tile' ? 'List view' : 'Tiled view'}
          onClick={() => { const nx = viewMode === 'tile' ? 'list' : 'tile'; setViewMode(nx); try { localStorage.setItem('hs-files-view', nx); } catch { /* noop */ } }}>
          <Icon name={viewMode === 'tile' ? 'list' : 'grid'} />
        </button>
        <button type="button" className="btn" id="refreshFilesBtn" aria-label="Refresh" title="Refresh" onClick={() => load(path, query)}><Icon name="refresh" /></button>
      </div>

      {panelVisible && (
        <div className="upload-panel" id="uploadPanel">
          <p className="upload-status" id="uploadStatus" role="status">{fileStatus}</p>
          {lotLine && <div id="uploadLotLine" className="muted small">{lotLine}</div>}
          <div className="bulk-bar" style={{ margin: '.25rem 0 0' }}>
            <span id="uploadResumeText">
              {uploadControl.running
                ? (uploadControl.paused ? 'Paused.' : 'Uploading…')
                : sessPending ? 'Upload interrupted: ' + (sessPending.done || []).length + ' of ' + sessPending.items.length + ' file(s) done into ' + sessPending.dest + '.' : ''}
            </span>
            <button type="button" className="btn small-btn" id="uploadPauseBtn" disabled={!uploadControl.running || uploadControl.paused} onClick={() => pauseUploads()}>Pause</button>
            <button type="button" className="btn small-btn" id="uploadResumeBtn" disabled={resumeDisabled} onClick={onResumeClick}>Resume</button>
            <button type="button" className="btn small-btn danger" id="uploadResumeDiscard" onClick={() => { stopUploads(); clearPendingSession(pendingSession()); props.setFileStatus(null); props.setLotLine(''); toast('Upload discarded'); }}>Discard</button>
          </div>
        </div>
      )}

      {(has('files.move') || has('files.delete') || has('files.download')) && entries.length > 0 && (
        <div className="bulk-bar" id="fileBulkBar">
          <label className="bulk-select-all">
            <input type="checkbox" id="fileSelectAll" checked={selCount > 0 && selCount === selectable.length}
              ref={(el) => { if (el) el.indeterminate = selCount > 0 && selCount < selectable.length; }}
              onChange={(e) => setSelected(e.target.checked ? new Set(selectable.map((x) => x.path)) : new Set())} /> Select all
          </label>
          <span className="muted small" id="fileSelectedCount">{selCount ? selCount + ' selected' : ''}</span>
          {has('files.move') && <button type="button" className="btn small-btn" id="fileMoveAllBtn" disabled={!selCount} onClick={() => setMoveFor(selectable.filter((x) => selected.has(x.path)).map((x) => x.path))}>Move all</button>}
          {has('files.download') && <button type="button" className="btn small-btn" id="fileDownloadBtn" disabled={!selCount} onClick={bulkDownload}>Download</button>}
          {has('files.delete') && <button type="button" className="btn small-btn danger" id="fileDeleteAllBtn" disabled={!selCount} onClick={bulkDelete}>Delete</button>}
        </div>
      )}

      <div id="dropZone" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
        <div className={'grid file-grid' + (viewMode === 'list' ? ' list-view' : '')} id="fileGrid">
          {pageEntries.map((e) => {
            const isDir = e.type === 'dir';
            const topLevel = e.path === '' || e.path.indexOf('/') < 0 || /^personal\/[^/]+$/.test(e.path);
            const menuOpen = openMenuPath === e.path;
            const openEntry = () => { if (isDir) navTo(e.path); else openPreview(e.path, e.name); };
            return (
              <div key={e.path} className={'card file-card' + (selected.has(e.path) ? ' selected' : '')} data-card-path={e.path}
                onClick={(ev) => {
                  if ((ev.target as HTMLElement).closest('button, a, input, label, .card-menu')) return;
                  openEntry();
                }}>
                {canSelectEntry(e) && (
                  <label className="file-select"><input type="checkbox" checked={selected.has(e.path)} aria-label={'Select ' + e.name}
                    onClick={(ev) => ev.stopPropagation()}
                    onChange={(ev) => toggleSelect(e.path, ev.target.checked)} /></label>
                )}
                {isDir ? (
                  <button type="button" className="thumb" onClick={() => navTo(e.path)} aria-label={'Open ' + e.name}>
                    <span dangerouslySetInnerHTML={{ __html: svgIcon(folderIconFor(e).icon, folderIconFor(e).cls) }} />
                  </button>
                ) : isImage(e.name) ? (
                  <button type="button" className="thumb" data-preview={e.path} data-name={e.name} onClick={() => openPreview(e.path, e.name)} aria-label={'Preview ' + e.name}>
                    <img src={thumbUrl(e.path)} alt="" loading="lazy" />
                  </button>
                ) : isVideo(e.name) ? (
                  <button type="button" className="thumb" data-preview={e.path} data-name={e.name} onClick={() => openPreview(e.path, e.name)} aria-label={'Preview ' + e.name}>
                    <span className="play-badge" /><span className="type-badge" dangerouslySetInnerHTML={{ __html: svgIcon('video') }} />
                  </button>
                ) : (
                  <button type="button" className="thumb doc-thumb" data-preview={e.path} data-name={e.name} onClick={() => openPreview(e.path, e.name)} aria-label={'Preview ' + e.name}>
                    <span dangerouslySetInnerHTML={{ __html: iconFor(e.name) }} />
                    <span className="type-badge" dangerouslySetInnerHTML={{ __html: svgIcon(kindForIcon(e.name)) }} />
                  </button>
                )}
                <div className="fname">{e.name}</div>
                <div className="file-card-foot">
                  <div className="fmeta">{isDir ? 'Folder' : fmtSize(e.size)} · {fmtDate(e.modTime)}{!isDir && bandwidthBps > 0 && e.size ? ' · ' + fmtDuration(e.size / bandwidthBps) : ''}</div>
                  <button type="button" className="btn small-btn card-menu-btn" aria-haspopup="menu" aria-expanded={menuOpen}
                    aria-label={'More actions for ' + e.name}
                    onClick={(ev) => { ev.stopPropagation(); setOpenMenuPath(menuOpen ? null : e.path); }}>
                    <span dangerouslySetInnerHTML={{ __html: svgIcon('more') }} />
                  </button>
                </div>
                {menuOpen && (
                  <div className="card-menu" role="menu">
                    {isDir && <button type="button" onClick={() => { setOpenMenuPath(null); navTo(e.path); }}><span dangerouslySetInnerHTML={{ __html: svgIcon('folder') }} />Open</button>}
                    {!isDir && has('files.download') && <button type="button" onClick={() => { setOpenMenuPath(null); openPreview(e.path, e.name); }}><span dangerouslySetInnerHTML={{ __html: svgIcon('eye') }} />Preview</button>}
                    {!isDir && has('files.download') && <a href={contentUrl(e.path)} download onClick={() => setOpenMenuPath(null)}><span dangerouslySetInnerHTML={{ __html: svgIcon('download') }} />Download</a>}
                    {!isDir && has('files.pin') && <button type="button" onClick={() => { setOpenMenuPath(null); doPin(e); }}><span dangerouslySetInnerHTML={{ __html: svgIcon('pin') }} />{favSet.has(e.path) ? 'Unpin' : 'Pin'}</button>}
                    {has('files.rename') && !topLevel && <button type="button" onClick={() => { setOpenMenuPath(null); doRename(e); }}><span dangerouslySetInnerHTML={{ __html: svgIcon('edit') }} />Rename</button>}
                    {has('files.move') && !topLevel && <button type="button" onClick={() => { setOpenMenuPath(null); setMoveFor([e.path]); }}><span dangerouslySetInnerHTML={{ __html: svgIcon('move') }} />Move</button>}
                    {has('files.delete') && !topLevel && <button type="button" className="menu-danger" onClick={() => { setOpenMenuPath(null); doDelete(e); }}><span dangerouslySetInnerHTML={{ __html: svgIcon('trash') }} />Delete</button>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {entries.length > PAGE_SIZE && (
          <div className="files-pager">
            <button type="button" className="btn small-btn" disabled={safePage <= 0} onClick={() => setPage(safePage - 1)}>Prev</button>
            <span className="muted small">Page {safePage + 1} of {pageCount} · {entries.length} items</span>
            <button type="button" className="btn small-btn" disabled={safePage >= pageCount - 1} onClick={() => setPage(safePage + 1)}>Next</button>
          </div>
        )}
        {!entries.length && <p className="muted" id="filesEmpty">This folder is empty.</p>}
      </div>

      {folderName !== null && (
        <Modal open labelledBy="newFolderTitle" onClose={() => setFolderName(null)}>
          <div className="modal-head"><strong id="newFolderTitle">New folder</strong>
            <button type="button" className="btn small-btn" onClick={() => setFolderName(null)}>Close</button></div>
          <label className="field"><span>Folder name</span>
            <input value={folderName} onChange={(e) => setFolderName(e.target.value)} placeholder="e.g. holidays" required autoFocus
              onKeyDown={(e) => { if (e.key === 'Enter') createFolder(); }} />
          </label>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => setFolderName(null)}>Cancel</button>
            <button type="button" className="btn primary" onClick={createFolder}>Create folder</button>
          </div>
        </Modal>
      )}

      {moveFor && (
        <MovePicker paths={moveFor} fromPath={path} onClose={() => setMoveFor(null)}
          onDone={async () => { setMoveFor(null); toast('Moved'); load(path, query); }} toast={toast} />
      )}

      {confirm && (
        <Modal open onClose={() => setConfirm(null)}>
          <div className="modal-head"><strong>Confirm</strong></div>
          <p>{confirm.msg}</p>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => setConfirm(null)}>Cancel</button>
            <button type="button" className={'btn ' + (confirm.danger ? 'danger' : 'primary')}
              onClick={() => { const r = confirm.run; setConfirm(null); r(); }}>{confirm.label}</button>
          </div>
        </Modal>
      )}
    </section>
  );
}

function kindForIcon(name: string): string {
  return iconFor(name) ? (name.split('.').pop() || '').toLowerCase() === 'pdf' ? 'doc' : 'doc' : 'doc';
}

function MovePicker({ paths, fromPath, onClose, onDone, toast }: {
  paths: string[]; fromPath: string; onClose: () => void; onDone: () => void; toast: (m: string, e?: boolean) => void;
}) {
  const [cur, setCur] = useState(fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '');
  const [dirs, setDirs] = useState<Entry[]>([]);
  useEffect(() => {
    api<any>('/api/files?path=' + encodeURIComponent(cur)).then((d) => {
      setDirs((d.entries || []).filter((e: Entry) => e.type === 'dir'));
    }).catch((e: any) => toast(e.message, true));
  }, [cur, toast]);
  const move = async () => {
    try {
      for (const p of paths) await apiJSON('/api/files/move', 'POST', { from: p, toDir: cur });
      onDone();
    } catch (e: any) { toast(e.message, true); }
  };
  return (
    <Modal open onClose={onClose} labelledBy="moveTitle" wide>
      <div className="modal-head">
        <strong id="moveTitle">{paths.length > 1 ? 'Move ' + paths.length + ' items' : 'Move file'}</strong>
        <button type="button" className="btn small-btn" onClick={onClose}>Close</button>
      </div>
      <p className="muted small">Into: <strong>{cur || 'Home'}</strong></p>
      <div className="move-list">
        {cur && <button type="button" className="btn small-btn" onClick={() => setCur(cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : '')}>↑ Up</button>}
        {dirs.map((d) => (
          <button key={d.path} type="button" className="btn small-btn" onClick={() => setCur(d.path)}>
            <span dangerouslySetInnerHTML={{ __html: svgIcon(folderIconFor(d).icon, folderIconFor(d).cls) }} /> {d.name}
          </button>
        ))}
        {!dirs.length && <p className="muted small">No subfolders here.</p>}
      </div>
      <div className="modal-actions">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" onClick={move}>Move here</button>
      </div>
    </Modal>
  );
}

/* ================= Preview ================= */

function PreviewModal({ p, name, has, toast, onClose, onOpen, favSet, onToggleFav }: {
  p: string; name: string; has: (x: string) => boolean; toast: (m: string, e?: boolean) => void;
  onClose: () => void; onOpen: (p: string, n: string) => void;
  favSet: Set<string>; onToggleFav: (p: string) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [idx, setIdx] = useState(-1);
  const ext = (name.split('.').pop() || '').toLowerCase();
  const textExts = ['txt', 'md', 'json', 'log', 'csv', 'js', 'css', 'xml', 'yml', 'yaml'];
  const previewable = isImage(name) || isVideo(name) || ext === 'pdf' || textExts.indexOf(ext) >= 0;

  // nav list is provided by the Files page via window-level custom event data:
  const navList = (): { path: string; name: string }[] => {
    try {
      const raw = sessionStorage.getItem('hs-preview-list');
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  };

  useEffect(() => {
    const list = navList();
    setIdx(list.findIndex((e) => e.path === p));
  }, [p, name]);

  useEffect(() => {
    if (!previewable || isImage(name) || isVideo(name) || ext === 'pdf') return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(contentUrl(p), { headers: { 'X-Home-App': '1' }, credentials: 'same-origin' });
        const t = await res.text();
        if (!cancelled) setText(t.length > 200000 ? t.slice(0, 200000) + '\n… (truncated)' : t);
      } catch { if (!cancelled) setText('Could not load text preview.'); }
    })();
    return () => { cancelled = true; };
  }, [p, name, ext, previewable]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') document.getElementById('previewPrev')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      if (e.key === 'ArrowRight') document.getElementById('previewNext')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const list = navList();
  const canNav = idx >= 0 && list.length > 1;
  const go = (d: number) => {
    const nxt = list[idx + d];
    if (nxt) onOpen(nxt.path, nxt.name);
  };

  return (
    <Modal open onClose={onClose} labelledBy="previewTitle" wide>
      <div className="modal-head">
        <strong id="previewTitle">{name}</strong>
        {previewable && canNav && <span className="muted small">{idx + 1} / {list.length}</span>}
        <span style={{ flex: 1 }} />
        {previewable && has('files.pin') && (
          <button type="button" className={'fav-star' + (favSet.has(p) ? ' on' : '')} id="previewFavWrap"
            aria-pressed={favSet.has(p)} aria-label={favSet.has(p) ? 'Remove from favourites' : 'Add to favourites'}
            title={favSet.has(p) ? 'Favourited' : 'Favourite'}
            onClick={() => onToggleFav(p)}>{favSet.has(p) ? '\u2605' : '\u2606'}</button>
        )}
        <a className="btn small-btn" id="previewDownload" href={contentUrl(p)} download>Download</a>
        <button type="button" className="btn small-btn" id="previewClose" onClick={onClose}>Close</button>
      </div>
      <div className="preview-stage">
        <div id="previewBody">
          {isImage(name) ? <ProgressiveImage p={p} name={name} />
            : isVideo(name) ? <video controls preload="metadata" src={contentUrl(p)} />
            : ext === 'pdf' ? <iframe title="PDF preview" src={contentUrl(p)} />
            : previewable ? <pre className="preview-text">{text ?? 'Loading text preview…'}</pre>
            : <p className="muted">No preview available — use Download.</p>}
        </div>
        {canNav && (
          <>
            <button type="button" className="preview-nav-btn preview-nav-prev" id="previewPrev" aria-label="Previous item" disabled={idx <= 0} onClick={() => go(-1)}>‹</button>
            <button type="button" className="preview-nav-btn preview-nav-next" id="previewNext" aria-label="Next item" disabled={idx >= list.length - 1} onClick={() => go(1)}>›</button>
          </>
        )}
      </div>
    </Modal>
  );
}

function ProgressiveImage({ p, name }: { p: string; name: string }) {
  const [src, setSrc] = useState(thumbUrl(p, 'thumb'));
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setSrc(thumbUrl(p, 'thumb'));
    setFailed(false);
    const hi = new Image();
    hi.onload = () => setSrc(thumbUrl(p, 'preview'));
    hi.onerror = () => {};
    hi.src = thumbUrl(p, 'preview');
  }, [p]);
  if (failed) return <p className="muted">Preview unavailable for this image — use Download.</p>;
  return <img className="preview-img" alt={name} src={src} onError={() => setFailed(true)} />;
}

/* ================= Notes / Trash / Profile ================= */

function NotesPage({ me, has, toast }: { me: UserInfo; has: (p: string) => boolean; toast: (m: string, e?: boolean) => void }) {
  const [scope, setScope] = useState<'personal' | 'shared'>('personal');
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<NoteItem | null | 'new'>(null);
  const load = useCallback(async () => {
    try {
      const data = await api<any>('/api/notes?scope=' + scope + (q ? '&q=' + encodeURIComponent(q) : ''));
      setNotes(data.notes || []);
    } catch (e: any) { toast(e.message, true); }
  }, [scope, q, toast]);
  useEffect(() => { load(); }, [load]);
  const save = async (n: NoteItem | 'new', body: { title: string; body: string; scope: string }) => {
    try {
      if (n === 'new') await apiJSON('/api/notes', 'POST', body);
      else await apiJSON('/api/notes/' + encodeURIComponent((n as NoteItem).id), 'PUT', body);
      toast('Note saved'); setEditing(null); load();
    } catch (e: any) { toast(e.message, true); }
  };
  const remove = async (n: NoteItem) => {
    try { await api('/api/notes/' + encodeURIComponent(n.id), { method: 'DELETE' }); toast('Note deleted'); load(); }
    catch (e: any) { toast(e.message, true); }
  };
  return (
    <section id="view-notes">
      <h1>Notepad</h1>
      <div className="tabs">
        <button type="button" className={'btn tab-btn' + (scope === 'personal' ? ' active' : '')} onClick={() => setScope('personal')}>Personal</button>
        <button type="button" className={'btn tab-btn' + (scope === 'shared' ? ' active' : '')} onClick={() => setScope('shared')}>Shared</button>
      </div>
      <div className="toolbar">
        <span className="grow"><input type="search" placeholder="Search notes…" aria-label="Search notes" value={q} onChange={(e) => setQ(e.target.value)} /></span>
        {has('notes.write') && <button type="button" className="btn primary" onClick={() => setEditing('new')}>+ New note</button>}
      </div>
      <div className="grid notes-grid">
        {notes.map((n) => {
          const canEdit = has('notes.write') && (n.scope === 'shared' || n.owner === me.username);
          return (
            <div key={n.id} className="card note-card">
              <h3>{n.title}</h3>
              <p>{n.body}</p>
              <p className="muted small">Updated {fmtDate(n.updatedAt)} by {n.updatedBy || n.owner}</p>
              {canEdit && (
                <div className="row-actions">
                  <button type="button" className="btn small-btn" onClick={() => setEditing(n)}>Edit</button>
                  <button type="button" className="btn small-btn danger" onClick={() => remove(n)}>Delete</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {!notes.length && <p className="muted">No notes here yet.</p>}
      {editing && <NoteEditor note={editing === 'new' ? null : editing} scope={scope} onClose={() => setEditing(null)} onSave={(b) => save(editing, b)} />}
    </section>
  );
}

function NoteEditor({ note, scope, onClose, onSave }: { note: NoteItem | null; scope: string; onClose: () => void; onSave: (b: { title: string; body: string; scope: string }) => void }) {
  const [title, setTitle] = useState(note?.title || '');
  const [body, setBody] = useState(note?.body || '');
  const [sc, setSc] = useState(note?.scope || scope);
  return (
    <Modal open onClose={onClose} labelledBy="noteTitle">
      <div className="modal-head"><strong id="noteTitle">{note ? 'Edit note' : 'New note'}</strong>
        <button type="button" className="btn small-btn" onClick={onClose}>Close</button></div>
      <form onSubmit={(e) => { e.preventDefault(); onSave({ title: title.trim(), body: body.trim(), scope: sc }); }}>
        <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} required autoFocus /></label>
        <label className="field"><span>Scope</span>
          <select value={sc} onChange={(e) => setSc(e.target.value)}>
            <option value="personal">Personal</option><option value="shared">Shared</option>
          </select></label>
        <label className="field"><span>Note</span><textarea rows={8} value={body} onChange={(e) => setBody(e.target.value)} required /></label>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary">Save note</button>
        </div>
      </form>
    </Modal>
  );
}

function TrashPage({ has, toast }: { has: (p: string) => boolean; toast: (m: string, e?: boolean) => void }) {
  const [items, setItems] = useState<TrashItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const canRestore = has('files.restore');
  const canPurge = has('files.permanent_delete');
  const load = useCallback(async () => {
    try { const d = await api<any>('/api/files/trash'); setItems(d.items || []); setSelected(new Set()); }
    catch (e: any) { toast(e.message, true); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);
  const total = items.reduce((a, it) => a + (it.size || 0), 0);
  const restore = async (ids: string[]) => {
    for (const id of ids) { try { await apiJSON('/api/files/trash/restore', 'POST', { id }); } catch (e: any) { toast(e.message, true); } }
    toast('Restored ' + ids.length + ' item(s)'); load();
  };
  const purge = async (ids: string[]) => {
    for (const id of ids) { try { await api('/api/files/trash/' + encodeURIComponent(id), { method: 'DELETE' }); } catch (e: any) { toast(e.message, true); } }
    toast('Deleted ' + ids.length + ' item(s) forever'); load();
  };
  const toggle = (id: string, on: boolean) => setSelected((prev) => { const n = new Set(prev); if (on) n.add(id); else n.delete(id); return n; });
  return (
    <section id="view-trash">
      <h1>Trash</h1>
      <p className="muted small">Deleted files wait here before permanent removal. Permanent deletion requires the permanent-delete permission.</p>
      {items.length > 0 && <p className="muted small">Trash is using {fmtSize(total)} across {items.length} item(s).</p>}
      {(canRestore || canPurge) && items.length > 0 && (
        <div className="bulk-bar" id="trashBulkBar">
          <label className="bulk-select-all">
            <input type="checkbox" checked={selected.size === items.length && items.length > 0}
              onChange={(e) => setSelected(e.target.checked ? new Set(items.map((i) => i.id)) : new Set())} /> Select all
          </label>
          <span className="muted small">{selected.size ? selected.size + ' selected' : ''}</span>
          {canRestore && <button type="button" className="btn small-btn" disabled={!selected.size} onClick={() => restore([...selected])}>Restore</button>}
          {canPurge && <button type="button" className="btn small-btn danger" disabled={!selected.size} onClick={() => purge([...selected])}>Delete forever</button>}
        </div>
      )}
      {!items.length ? <div className="card"><p className="muted">Trash is empty.</p></div> : (
        <div className="trash-items">
          {items.map((it) => (
            <article key={it.id} className="card trash-item">
              {(canRestore || canPurge) && (
                <label className="trash-select">
                  <input type="checkbox" checked={selected.has(it.id)} aria-label={'Select ' + it.name}
                    onChange={(e) => toggle(it.id, e.target.checked)} />
                </label>
              )}
              <div className="trash-main">
                <strong>{it.name}</strong>
                <span className="muted small">{it.originalPath} · {it.owner} · {fmtSize(it.size)} · {fmtDate(it.trashedAt)}</span>
              </div>
              <div className="trash-row-actions">
                {canRestore && <button type="button" className="btn small-btn trash-action-btn" onClick={() => restore([it.id])}>Restore</button>}
                {canPurge && <button type="button" className="btn small-btn danger trash-action-btn" onClick={() => purge([it.id])}>Delete forever</button>}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function ProfilePage({ me, toast, onPasswordChanged }: { me: UserInfo; toast: (m: string, e?: boolean) => void; onPasswordChanged: () => void }) {
  const [cur, setCur] = useState('');
  const [nw, setNw] = useState('');
  const [cf, setCf] = useState('');
  const [err, setErr] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setErr('');
    if (nw.length < 6 || !/\d/.test(nw) || !/[^A-Za-z0-9]/.test(nw) || !/[a-z]/.test(nw) || !/[A-Z]/.test(nw)) {
      setErr('Password must be at least 6 characters with upper+lowercase, a number and a symbol.'); return;
    }
    if (nw !== cf) { setErr('New passwords do not match.'); return; }
    try {
      await apiJSON('/api/auth/change-password', 'POST', { currentPassword: cur, newPassword: nw });
      setCur(''); setNw(''); setCf('');
      if (me) (me as any).mustChangePassword = false;
      toast('Password changed'); onPasswordChanged();
    } catch (ex: any) { setErr(ex.message); }
  };
  return (
    <section id="view-profile">
      <h1>Profile</h1>
      <div className="card profile-card">
        <p className="muted small">{me.username} · {me.role}</p>
        {me.quotaMB ? <p className="muted small">Personal quota: {fmtSize(me.quotaMB * 1024 * 1024)}</p> : null}
        <form onSubmit={submit}>
          <label className="field"><span>Current password</span><input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" required /></label>
          <label className="field"><span>New password</span><input type="password" value={nw} onChange={(e) => setNw(e.target.value)} autoComplete="new-password" required /></label>
          <label className="field"><span>Confirm new password</span><input type="password" value={cf} onChange={(e) => setCf(e.target.value)} autoComplete="new-password" required /></label>
          <p className="muted small">At least 6 characters, with a number and one of !@#$%^&amp;* — nothing else.</p>
          {err && <p className="muted small" role="alert" style={{ color: 'var(--rose)' }}>{err}</p>}
          <button className="btn primary" type="submit">Change password</button>
        </form>
      </div>
    </section>
  );
}

/* ================= Admin ================= */

function AdminPage({ me, has, toast }: { me: UserInfo; has: (p: string) => boolean; toast: (m: string, e?: boolean) => void }) {
  const [tab, setTab] = useState<'users' | 'roles' | 'audit' | 'notif'>('users');
  const tabs: { id: typeof tab; label: string; perm: string }[] = [
    { id: 'users', label: 'Users', perm: 'users.manage' },
    { id: 'roles', label: 'Roles & permissions', perm: 'roles.manage' },
    { id: 'audit', label: 'Audit log', perm: 'audit.view' },
    { id: 'notif', label: 'Broadcasts', perm: 'notifications.manage' },
  ];
  const visible = tabs.filter((t) => has(t.perm));
  const active = visible.some((t) => t.id === tab) ? tab : (visible[0]?.id || 'users');
  return (
    <section id="view-admin">
      <h1>Admin</h1>
      <div className="tabs">
        {visible.map((t) => (
          <button key={t.id} type="button" className={'btn tab-btn' + (active === t.id ? ' active' : '')} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
      </div>
      {active === 'users' && <AdminUsers me={me} has={has} toast={toast} />}
      {active === 'roles' && <AdminRoles toast={toast} />}
      {active === 'audit' && <AdminAudit toast={toast} />}
      {active === 'notif' && <AdminBroadcasts toast={toast} />}
    </section>
  );
}

function AdminUsers({ me, has, toast }: { me: UserInfo; has: (p: string) => boolean; toast: (m: string, e?: boolean) => void }) {
  const [users, setUsers] = useState<any[]>([]);
  const [roles, setRoles] = useState<string[]>(['admin', 'editor', 'viewer']);
  const [page, setPage] = useState(0);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [permsFor, setPermsFor] = useState<any | null>(null);
  const [resetFor, setResetFor] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [form, setForm] = useState({ username: '', password: '', role: 'viewer', quotaMB: '0' });

  const load = useCallback(async () => {
    try {
      const d = await api<any>('/api/admin/users');
      setUsers(d.users || []);
      setRoles(d.roles || ['admin', 'editor', 'viewer']);
    } catch (e: any) { toast(e.message, true); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);

  const pageSize = 5;
  const totalPages = Math.max(1, Math.ceil(users.length / pageSize));
  const pageUsers = users.slice(page * pageSize, page * pageSize + pageSize);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiJSON('/api/admin/users', 'POST', { username: form.username.trim(), password: form.password, role: form.role, quotaMB: parseInt(form.quotaMB || '0', 10) || 0 });
      toast('User created — they must change the password at first sign-in');
      setForm({ username: '', password: '', role: 'viewer', quotaMB: '0' });
      load();
    } catch (ex: any) { toast(ex.message, true); }
  };
  const setRole = async (u: any, role: string) => {
    try { await apiJSON('/api/admin/users/' + encodeURIComponent(u.username), 'PUT', { role }); toast('Role updated for ' + u.username); load(); }
    catch (ex: any) { toast(ex.message, true); load(); }
  };
  const setDisabled = async (u: any, disabled: boolean) => {
    try { await apiJSON('/api/admin/users/' + encodeURIComponent(u.username), 'PUT', { disabled }); toast(u.username + (disabled ? ' disabled' : ' enabled')); load(); }
    catch (ex: any) { toast(ex.message, true); }
  };
  const doReset = async (pw: string) => {
    if (!resetFor) return;
    try { await apiJSON('/api/admin/users/' + encodeURIComponent(resetFor) + '/reset-password', 'POST', { password: pw }); toast('Password reset'); setResetFor(null); load(); }
    catch (ex: any) { toast(ex.message, true); }
  };
  const doDelete = async () => {
    if (!confirmDel) return;
    try { await api('/api/admin/users/' + encodeURIComponent(confirmDel), { method: 'DELETE' }); toast('User deleted'); setConfirmDel(null); load(); }
    catch (ex: any) { toast(ex.message, true); }
  };

  return (
    <div>
      <form className="card" id="createUserForm" onSubmit={create}>
        <h3>Create user</h3>
        <div className="inline-form">
          <label className="field"><span>Username (min 5)</span><input required value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} /></label>
          <label className="field"><span>Temporary password</span><input type="password" required value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" /></label>
          <label className="field"><span>Role</span>
            <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              {roles.map((r) => <option key={r} value={r}>{r}</option>)}
            </select></label>
          <label className="field"><span>Personal quota MB (0 = unlimited)</span><input type="number" min={0} value={form.quotaMB} onChange={(e) => setForm({ ...form, quotaMB: e.target.value })} /></label>
          <button className="btn primary" type="submit">Create user</button>
        </div>
        <p className="muted small">They will be forced to change this password at first sign-in.</p>
      </form>

      <div className="card" style={{ overflowX: 'auto' }}>
        <div className="table-scroll">
          <table>
            <thead><tr><th>User</th><th>Role</th><th>Status</th><th>Last login</th><th>Quota</th><th>Actions</th></tr></thead>
            <tbody>
              {pageUsers.map((u) => {
                const isAdmin = u.role === 'admin';
                const menuOpen = openMenu === u.username;
                return (
                  <tr key={u.username}>
                    <td><strong>{u.username}</strong>{u.mustChangePassword ? <span className="muted small"> (must change password)</span> : null}</td>
                    <td>{isAdmin ? <span className="superuser-badge">Super-user</span> : (
                      <select aria-label={'Role for ' + u.username} value={u.role} onChange={(e) => setRole(u, e.target.value)}>
                        {roles.map((r) => <option key={r} value={r}>{r}</option>)}
                      </select>)}</td>
                    <td>{u.disabled ? <span style={{ color: 'var(--rose)' }}>Disabled</span> : <span style={{ color: 'var(--green)' }}>Active</span>}</td>
                    <td>{fmtDate(u.lastLoginAt)}</td>
                    <td>{u.quotaMB ? fmtSize(u.quotaMB * 1024 * 1024) : '—'}</td>
                    <td>{isAdmin ? <span className="muted small">Super-user</span> : (
                      <div className="row-actions user-row-actions">
                        <button type="button" className="btn small-btn" data-menu-for={u.username} aria-haspopup="menu" aria-expanded={menuOpen}
                          aria-label={'Actions for ' + u.username}
                          onClick={(ev) => { ev.stopPropagation(); setOpenMenu(menuOpen ? null : u.username); }}>⋯</button>
                        {menuOpen && (
                          <div className="card-menu user-action-menu" role="menu">
                            <button type="button" onClick={() => { setOpenMenu(null); setPermsFor(u); }}>Permissions</button>
                            <button type="button" onClick={() => { setOpenMenu(null); setResetFor(u.username); }}>Reset password</button>
                            {u.username !== me.username && (
                              <button type="button" onClick={() => { setOpenMenu(null); setDisabled(u, !u.disabled); }}>{u.disabled ? 'Enable' : 'Disable'}</button>
                            )}
                            <button type="button" className="menu-danger" onClick={() => { setOpenMenu(null); setConfirmDel(u.username); }}>Delete</button>
                          </div>
                        )}
                      </div>
                    )}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {totalPages > 1 && (
          <div className="row-actions" style={{ marginTop: '.6rem' }}>
            <button type="button" className="btn small-btn" disabled={page <= 0} onClick={() => setPage(page - 1)}>Prev</button>
            <span className="muted small">Page {page + 1} of {totalPages}</span>
            <button type="button" className="btn small-btn" disabled={page >= totalPages - 1} onClick={() => setPage(page + 1)}>Next</button>
          </div>
        )}
      </div>

      {permsFor && <PermModal user={permsFor} onClose={() => setPermsFor(null)} onDone={() => { setPermsFor(null); load(); }} toast={toast} />}
      {resetFor && (
        <ResetPasswordModal target={resetFor} onClose={() => setResetFor(null)} onConfirm={doReset} />
      )}
      {confirmDel && (
        <Modal open onClose={() => setConfirmDel(null)}>
          <div className="modal-head"><strong>Delete user</strong></div>
          <p>Delete user {confirmDel}? Their personal files are kept in an orphaned folder for review — nothing is deleted with the account.</p>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={() => setConfirmDel(null)}>Cancel</button>
            <button type="button" className="btn danger" onClick={doDelete}>Delete user</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function PermModal({ user, onClose, onDone, toast }: { user: any; onClose: () => void; onDone: () => void; toast: (m: string, e?: boolean) => void }) {
  const [allPerms, setAllPerms] = useState<string[]>([]);
  const [extra, setExtra] = useState<string[]>(user.extraPerms || []);
  const [deny, setDeny] = useState<string[]>(user.denyPerms || []);
  useEffect(() => {
    api<any>('/api/admin/roles').then((d) => setAllPerms(d.permissions || [])).catch(() => {});
  }, []);
  const toggle = (set: string[], setFn: (v: string[]) => void, p: string) =>
    setFn(set.includes(p) ? set.filter((x) => x !== p) : [...set, p]);
  const save = async () => {
    try {
      await apiJSON('/api/admin/users/' + encodeURIComponent(user.username), 'PUT', { extraPerms: extra, denyPerms: deny });
      toast('Permissions updated'); onDone();
    } catch (e: any) { toast(e.message, true); }
  };
  return (
    <Modal open onClose={onClose} labelledBy="permTitle" wide>
      <div className="modal-head"><strong id="permTitle">Permissions — {user.username}</strong>
        <button type="button" className="btn small-btn" onClick={onClose}>Close</button></div>
      <p className="muted small">Role permissions apply first; extras add, denies remove. Denying a required admin permission is rejected by the server.</p>
      <div className="perm-cols">
        <div>
          <h3>Extra permissions</h3>
          {allPerms.map((p) => (
            <label key={p} className="perm-row"><input type="checkbox" checked={extra.includes(p)} onChange={() => toggle(extra, setExtra, p)} /> {p}</label>
          ))}
        </div>
        <div>
          <h3>Deny permissions</h3>
          {allPerms.map((p) => (
            <label key={p} className="perm-row"><input type="checkbox" checked={deny.includes(p)} onChange={() => toggle(deny, setDeny, p)} /> {p}</label>
          ))}
        </div>
      </div>
      <div className="modal-actions">
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" onClick={save}>Save permissions</button>
      </div>
    </Modal>
  );
}

function ResetPasswordModal({ target, onClose, onConfirm }: { target: string; onClose: () => void; onConfirm: (pw: string) => void }) {
  const [pw, setPw] = useState('');
  const [show, setShow] = useState(false);
  return (
    <Modal open onClose={onClose} labelledBy="resetTitle">
      <div className="modal-head"><strong id="resetTitle">Reset password — {target}</strong>
        <button type="button" className="btn small-btn" onClick={onClose}>Close</button></div>
      <form onSubmit={(e) => { e.preventDefault(); onConfirm(pw); }}>
        <p className="muted small">They must change it at next sign-in; existing sessions are signed out.</p>
        <label className="field"><span>New temporary password</span>
          <span className="pw-row">
            <input type={show ? 'text' : 'password'} value={pw} onChange={(e) => setPw(e.target.value)} required autoFocus />
            <button type="button" className="btn small-btn" aria-pressed={show} onClick={() => setShow(!show)}>{show ? 'Hide' : 'Show'}</button>
          </span></label>
        <p className="muted small">At least 6 characters, with a number and one of !@#$%^&amp;*.</p>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary">Reset password</button>
        </div>
      </form>
    </Modal>
  );
}

function AdminRoles({ toast }: { toast: (m: string, e?: boolean) => void }) {
  const [data, setData] = useState<any>(null);
  const [draft, setDraft] = useState<Record<string, string[]>>({});
  const load = useCallback(async () => {
    try {
      const d = await api<any>('/api/admin/roles');
      setData(d);
      const map: Record<string, string[]> = {};
      Object.entries(d.roles || {}).forEach(([k, v]: any) => { map[k] = [...(v.permissions || [])]; });
      setDraft(map);
    } catch (e: any) { toast(e.message, true); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);
  if (!data) return <p className="muted">Loading roles…</p>;
  const allPerms: string[] = data.permissions || [];
  const roleNames: string[] = data.roleNames || Object.keys(draft);
  const toggle = (role: string, p: string) =>
    setDraft((d) => ({ ...d, [role]: (d[role] || []).includes(p) ? d[role].filter((x) => x !== p) : [...(d[role] || []), p] }));
  const save = async () => {
    const roles: Record<string, any> = {};
    roleNames.forEach((r) => { roles[r] = { label: data.roles[r]?.label || r, permissions: draft[r] || [] }; });
    try { await apiJSON('/api/admin/roles', 'PUT', { roles }); toast('Roles updated'); load(); }
    catch (e: any) { toast(e.message, true); }
  };
  const reset = async () => {
    if (!window.confirm('Reset role permissions to defaults?')) return;
    try { await apiJSON('/api/admin/roles/reset', 'POST', {}); toast('Roles reset'); load(); }
    catch (e: any) { toast(e.message, true); }
  };
  return (
    <div className="card">
      <p className="muted small">Permission bundles per role. The server refuses changes that would leave no protected admin.</p>
      {roleNames.map((r) => (
        <div key={r} className="role-block">
          <h3>{data.roles[r]?.label || r} <span className="muted small">({r})</span></h3>
          <div className="perm-grid">
            {allPerms.map((p) => (
              <label key={p} className="perm-row">
                <input type="checkbox" checked={(draft[r] || []).includes(p)} onChange={() => toggle(r, p)} /> {p}
              </label>
            ))}
          </div>
        </div>
      ))}
      <div className="row-actions" style={{ marginTop: '.8rem' }}>
        <button type="button" className="btn primary" onClick={save}>Save roles</button>
        <button type="button" className="btn" onClick={reset}>Reset to defaults</button>
      </div>
    </div>
  );
}

function AdminAudit({ toast }: { toast: (m: string, e?: boolean) => void }) {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const load = useCallback(async () => {
    try {
      const d = await api<any>('/api/admin/audit' + (q ? '?q=' + encodeURIComponent(q) : ''));
      setEntries(d.entries || []);
      setPage(0);
    } catch (e: any) { toast(e.message, true); }
  }, [q, toast]);
  useEffect(() => { load(); }, [load]);
  const perPage = 30;
  const pages = Math.max(1, Math.ceil(entries.length / perPage));
  const shown = entries.slice(page * perPage, page * perPage + perPage);
  return (
    <div className="card">
      <div className="toolbar">
        <span className="grow"><input type="search" placeholder="Search audit (actor, action, target)…" aria-label="Search audit" value={q} onChange={(e) => setQ(e.target.value)} /></span>
      </div>
      {!shown.length && <p className="muted">No audit entries match.</p>}
      {shown.map((e, i) => (
        <div key={i} className="sys-log-row">
          <span className="muted small">{fmtDate(e.ts)}</span>
          <strong>{e.action}</strong>
          <span>{e.actor} · {e.target}{e.detail ? ' · ' + e.detail : ''}</span>
        </div>
      ))}
      {pages > 1 && (
        <div className="row-actions" style={{ marginTop: '.6rem' }}>
          <button type="button" className="btn small-btn" disabled={page <= 0} onClick={() => setPage(page - 1)}>Prev</button>
          <span className="muted small">Page {page + 1} of {pages}</span>
          <button type="button" className="btn small-btn" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}
    </div>
  );
}

function AdminBroadcasts({ toast }: { toast: (m: string, e?: boolean) => void }) {
  const [items, setItems] = useState<any[]>([]);
  const [form, setForm] = useState({ title: '', body: '', level: 'info', audience: 'all', expiresInHours: '0' });
  const load = useCallback(async () => {
    try { const d = await api<any>('/api/admin/notifications'); setItems(d.notifications || []); }
    catch (e: any) { toast(e.message, true); }
  }, [toast]);
  useEffect(() => { load(); }, [load]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const r = await apiJSON<any>('/api/admin/notifications', 'POST', { ...form, expiresInHours: parseInt(form.expiresInHours || '0', 10) || 0 });
      toast('Broadcast sent to ' + (r.notification?.recipients ?? '?') + ' user(s)');
      setForm({ title: '', body: '', level: 'info', audience: 'all', expiresInHours: '0' });
      load();
    } catch (ex: any) { toast(ex.message, true); }
  };
  const remove = async (id: string) => {
    try { await api('/api/admin/notifications/' + encodeURIComponent(id), { method: 'DELETE' }); load(); }
    catch (ex: any) { toast(ex.message, true); }
  };
  return (
    <div>
      <form className="card" onSubmit={submit}>
        <h3>Send broadcast</h3>
        <label className="field"><span>Title</span><input required value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></label>
        <label className="field"><span>Message</span><textarea rows={3} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} /></label>
        <div className="inline-form">
          <label className="field"><span>Level</span>
            <select value={form.level} onChange={(e) => setForm({ ...form, level: e.target.value })}>
              <option value="info">Info</option><option value="warn">Warning</option><option value="alert">Alert</option>
            </select></label>
          <label className="field"><span>Audience</span>
            <select value={form.audience} onChange={(e) => setForm({ ...form, audience: e.target.value })}>
              <option value="all">Everyone</option><option value="admin">Admins</option>
              <option value="owner">Owners</option><option value="editor">Editors</option>
              <option value="family">Family</option><option value="viewer">Viewers</option>
            </select></label>
          <label className="field"><span>Expires (hours, 0 = never)</span>
            <input type="number" min={0} value={form.expiresInHours} onChange={(e) => setForm({ ...form, expiresInHours: e.target.value })} /></label>
        </div>
        <button type="submit" className="btn primary">Send broadcast</button>
      </form>
      <div className="card">
        <h3>Broadcasts</h3>
        {!items.length && <p className="muted small">None yet.</p>}
        {items.map((n) => (
          <div key={n.id} className="sys-log-row">
            <span className="muted small">{fmtDate(n.createdAt)} · {n.audience} · {n.recipients ?? '?'} recipient(s)</span>
            <strong>{n.title}</strong>
            <span>{n.body}</span>
            <button type="button" className="btn small-btn danger" onClick={() => remove(n.id)}>Delete</button>
          </div>
        ))}
      </div>
    </div>
  );
}
