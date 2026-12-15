/* Upload engine: bounded-parallel queue, pause/resume, lot ETA, sessions.
   Framework-agnostic; the React shell subscribes via uploadUI callbacks. */
import { api, apiJSON, fmtDuration, fmtRate, fmtSize } from './api';

export interface UploadJob {
  file: File;
  dest: string;
  label: string;
  rel?: string;
}

export interface UploadSessionInfo {
  id: string;
  dest: string;
  items: { rel: string; size: number }[];
  done: string[];
  summary?: string;
}

export const uploadControl = { paused: false, stopped: false, running: false };
export const activeUploadXhrs = new Set<XMLHttpRequest>();

export const uploadUI = {
  onLot: (_text: string) => {},
  onPanel: () => {},
  onFileStatus: (_text: string | null) => {},
  onIntimation: (_text: string) => {},
};

export function pauseUploads() {
  uploadControl.paused = true;
  activeUploadXhrs.forEach((x: any) => { x._pauseAbort = true; try { x.abort(); } catch { /* noop */ } });
  uploadUI.onPanel();
}
export function resumeUploads() {
  uploadControl.paused = false;
  uploadUI.onPanel();
}
export function stopUploads() {
  uploadControl.stopped = true;
  uploadControl.paused = false;
  activeUploadXhrs.forEach((x: any) => { x._pauseAbort = true; try { x.abort(); } catch { /* noop */ } });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function uploadOne(
  file: File, destPath: string,
  onProgress?: ((pct: number | null, loaded: number) => void) | null,
  label?: string, silent?: boolean,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append('path', destPath);
    fd.append('file', file);
    const xhr = new XMLHttpRequest();
    (xhr as any)._pauseAbort = false;
    activeUploadXhrs.add(xhr);
    xhr.open('POST', '/api/files/upload');
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Home-App', '1');
    const startedAt = Date.now();
    xhr.upload.onprogress = (e) => {
      const pct = e.lengthComputable ? Math.round((e.loaded / Math.max(1, e.total)) * 100) : null;
      if (onProgress) onProgress(pct, e.loaded);
      if (silent) return;
      const elapsed = (Date.now() - startedAt) / 1000;
      let eta = '';
      if (e.lengthComputable && e.loaded > 0 && elapsed > 0.5) {
        const bps = e.loaded / elapsed;
        eta = ' · ' + fmtRate(bps) + ' · ' + fmtDuration((e.total - e.loaded) / bps) + ' left';
      }
      uploadUI.onFileStatus('Uploading: ' + (label || file.name) + (pct === null ? ' …' : ' (' + pct + '%)') + eta);
    };
    xhr.onload = () => {
      activeUploadXhrs.delete(xhr);
      let data: any = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch { /* ignore */ }
      if (xhr.status === 401) { window.location.href = '/login.html'; reject(new Error('Signed out.')); return; }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || ('Upload failed (' + xhr.status + ')')));
    };
    xhr.onerror = () => {
      activeUploadXhrs.delete(xhr);
      if ((xhr as any)._pauseAbort) { const pe: any = new Error('Paused'); pe.code = 'PAUSED'; reject(pe); return; }
      reject(new Error('Upload failed — connection error.'));
    };
    xhr.onabort = () => {
      activeUploadXhrs.delete(xhr);
      const ae: any = new Error((xhr as any)._pauseAbort ? 'Paused' : 'Upload cancelled.');
      ae.code = (xhr as any)._pauseAbort ? 'PAUSED' : 'ABORTED';
      reject(ae);
    };
    xhr.send(fd);
  });
}

export interface RunResult { ok: number; failed: number; firstErr: string }

export async function runUploadJobs(
  jobs: UploadJob[],
  opts: { onFileDone?: (job: UploadJob) => void; concurrency?: number } = {},
): Promise<RunResult> {
  const concurrency = opts.concurrency ?? 3;
  const totalBytes = jobs.reduce((s, j) => s + j.file.size, 0);
  let doneBytes = 0, doneCount = 0, failed = 0, firstErr = '';
  const inFlight = new Map<number, number>();
  let lastBytes = 0, lastT = Date.now(), rate = 0;
  const queue = jobs.slice();
  uploadControl.paused = false;
  uploadControl.stopped = false;
  uploadControl.running = true;
  uploadUI.onPanel();

  const lotLine = () => {
    let inflightBytes = 0;
    inFlight.forEach((v) => { inflightBytes += v || 0; });
    const cur = doneBytes + inflightBytes;
    const now = Date.now();
    if (now - lastT >= 500) {
      const r = (cur - lastBytes) / ((now - lastT) / 1000);
      if (r > 0) rate = rate ? rate * 0.6 + r * 0.4 : r;
      lastBytes = cur; lastT = now;
    }
    const remain = Math.max(0, totalBytes - cur);
    const eta = rate > 0 ? fmtDuration(remain / rate) : '';
    uploadUI.onLot(
      'Lot: ' + doneCount + '/' + jobs.length + ' files · ' + fmtSize(cur) + ' / ' + fmtSize(totalBytes) +
      (rate ? ' · ' + fmtRate(rate) : '') + (eta ? ' · lot ' + eta + ' left' : ''));
  };

  const waitWhilePaused = async (): Promise<void> => {
    while (uploadControl.paused && !uploadControl.stopped) await sleepMs(200);
  };

  const worker = async (): Promise<void> => {
    while (queue.length && !uploadControl.stopped) {
      await waitWhilePaused();
      if (uploadControl.stopped || !queue.length) return;
      const job = queue.shift()!;
      const myIdx = jobs.indexOf(job);
      try {
        await uploadOne(job.file, job.dest, (pct, loaded) => {
          inFlight.set(myIdx, loaded || 0);
          lotLine();
        }, job.label, true);
        inFlight.delete(myIdx);
        doneCount++; doneBytes += job.file.size;
        if (opts.onFileDone) opts.onFileDone(job);
        lotLine();
        uploadUI.onPanel();
      } catch (e: any) {
        inFlight.delete(myIdx);
        if (e && e.code === 'PAUSED') {
          queue.unshift(job);
          await waitWhilePaused();
          continue;
        }
        failed++;
        if (!firstErr) firstErr = e?.message || 'Upload failed';
        lotLine();
      }
    }
  };

  const workers: Promise<void>[] = [];
  for (let w = 0; w < concurrency; w++) workers.push(worker());
  await Promise.all(workers);
  uploadControl.running = false;
  uploadUI.onPanel();
  return { ok: doneCount, failed, firstErr };
}

/* ---------------- upload sessions (resumable) ---------------- */

const SESS_KEY = 'hs-upload-session';

export function pendingSession(): UploadSessionInfo | null {
  try {
    const raw = localStorage.getItem(SESS_KEY);
    return raw ? (JSON.parse(raw) as UploadSessionInfo) : null;
  } catch { return null; }
}
export function savePendingSession(sess: UploadSessionInfo) {
  try { localStorage.setItem(SESS_KEY, JSON.stringify(sess)); } catch { /* noop */ }
}
export function clearPendingSession(sess?: UploadSessionInfo | null) {
  try { localStorage.removeItem(SESS_KEY); } catch { /* noop */ }
  if (sess?.id) {
    api('/api/files/upload-session/' + encodeURIComponent(sess.id), { method: 'DELETE' }).catch(() => {});
  }
  uploadUI.onPanel();
}

export function uploadSummary(destPath: string, items: { file: File; rel: string }[]) {
  const folders = new Set<string>();
  const top: Record<string, number> = {};
  let bytes = 0;
  items.forEach((it) => {
    bytes += it.file.size;
    const seg = it.rel.split('/');
    if (seg.length > 1) {
      for (let i = 1; i < seg.length; i++) folders.add(seg.slice(0, i).join('/'));
      top[seg[0]] = (top[seg[0]] || 0) + 1;
    }
  });
  const topParts = Object.keys(top).sort((a, b) => top[b] - top[a]).slice(0, 5)
    .map((k) => k + ': ' + top[k]);
  const mb = bytes >= 1024 * 1024 ? Math.round(bytes / (1024 * 1024)) + ' MB' : Math.round(bytes / 1024) + ' KB';
  return {
    text: items.length + ' files · ' + folders.size + ' folders · ' + mb + ' → ' + destPath,
    summary: items.length + ' files, ' + folders.size + ' folders, ' + mb + (topParts.length ? ' [' + topParts.join(', ') + ']' : ''),
    bytes,
  };
}

export async function createUploadSession(
  destPath: string, items: { file: File; rel: string }[],
): Promise<UploadSessionInfo | null> {
  const sum = uploadSummary(destPath, items);
  uploadUI.onIntimation('Upload queued: ' + sum.text + ' (progress is logged — refresh-safe)');
  try {
    const r = await apiJSON('/api/files/upload-session', 'POST', {
      dest: destPath,
      summary: sum.summary,
      items: items.map((it) => ({ rel: it.rel, size: it.file.size })),
    });
    const sess: UploadSessionInfo = {
      id: r.session.id,
      dest: destPath,
      items: items.map((it) => ({ rel: it.rel, size: it.file.size })),
      done: [],
      summary: sum.summary,
    };
    savePendingSession(sess);
    uploadUI.onPanel();
    return sess;
  } catch {
    return null;
  }
}

export function markSessionDone(sess: UploadSessionInfo | null, rel: string) {
  if (!sess?.id) return;
  if (!sess.done.includes(rel)) sess.done.push(rel);
  savePendingSession(sess);
  uploadUI.onPanel();
  apiJSON('/api/files/upload-session/' + encodeURIComponent(sess.id) + '/complete', 'POST', { rel }).catch(() => {});
}

/** Fetch server-side sessions; adopt the newest incomplete one if local state is missing/stale. */
export async function fetchServerSessions(): Promise<any[]> {
  try {
    const r = await api('/api/files/upload-sessions');
    return (r && r.sessions) || [];
  } catch { return []; }
}

export async function adoptServerSession(): Promise<UploadSessionInfo | null> {
  const list = await fetchServerSessions();
  let active: any = null;
  list.forEach((x) => { if (x.done < x.total) active = x; });
  if (!active) return pendingSession();
  const local = pendingSession();
  if (local && local.id === active.id) return local;
  try {
    const r = await api('/api/files/upload-session/' + encodeURIComponent(active.id));
    if (!r?.session) return local;
    const items: { rel: string; size: number }[] = [];
    const done: string[] = [];
    Object.keys(r.session.files || {}).sort().forEach((rel) => {
      const f = r.session.files[rel];
      items.push({ rel, size: f.size });
      if (f.done) done.push(rel);
    });
    const sess: UploadSessionInfo = { id: r.session.id, dest: r.session.dest, items, done, summary: r.session.summary };
    savePendingSession(sess);
    return sess;
  } catch {
    return local;
  }
}
