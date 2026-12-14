/* API client + shared helpers (ported from the vanilla app.js). */
import { svgIcon } from './icons';

export interface Entry {
  name: string; path: string; type: 'dir' | 'file'; size: number; modTime: string;
}
export interface UserInfo {
  username: string; role: string; disabled?: boolean; mustChangePassword?: boolean;
  quotaMB?: number; permissions?: string[]; lastLoginAt?: string;
}
export interface LinkItem {
  id: string; name: string; url: string; desc?: string; kind?: string; emoji?: string; visibility?: string;
}
export interface NoteItem {
  id: string; title: string; body: string; scope: string; owner: string;
  createdAt: string; updatedAt: string; updatedBy?: string;
}
export interface TrashItem {
  id: string; name: string; originalPath: string; owner: string; size: number; trashedAt: string; isDir?: boolean;
}
export interface AuditEntry { ts: string; actor: string; action: string; target: string; detail?: string }

export function contentUrl(p: string): string {
  return '/api/files/content?path=' + encodeURIComponent(p);
}
export function thumbUrl(p: string, size = 'thumb'): string {
  return '/api/files/thumb?path=' + encodeURIComponent(p) + '&size=' + size;
}

export function fmtSize(bytes: number): string {
  if (!bytes && bytes !== 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i === 0 ? String(Math.round(n)) : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + units[i];
}
export function fmtDate(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: 'numeric', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}
export function fmtDuration(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '';
  sec = Math.round(sec);
  if (sec < 60) return '≈ ' + sec + 's';
  const m = Math.floor(sec / 60); const s = sec % 60;
  if (m < 60) return s ? '≈ ' + m + 'm ' + s + 's' : '≈ ' + m + 'm';
  const h = Math.floor(m / 60);
  return '≈ ' + h + 'h ' + (m % 60) + 'm';
}
export function fmtRate(bps: number): string {
  if (!bps || bps <= 0) return '';
  if (bps < 1024 * 1024) return Math.round(bps / 1024) + ' KB/s';
  return (bps / (1024 * 1024)).toFixed(1) + ' MB/s';
}
export function fmtUptime(sec: number): string {
  sec = Math.max(0, Math.floor(sec || 0));
  const d = Math.floor(sec / 86400); const h = Math.floor((sec % 86400) / 3600); const m = Math.floor((sec % 3600) / 60);
  return (d ? d + 'd ' : '') + (h ? h + 'h ' : '') + m + 'm';
}
export function isImage(name: string): boolean {
  return /\.(jpe?g|png|gif|webp|bmp|svg)$/i.test(name);
}
export function isVideo(name: string): boolean {
  return /\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(name);
}

export function kindFor(name: string): { icon: string; cls: string } {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v'].indexOf(ext) >= 0) return { icon: 'video', cls: 'ic-video' };
  if (['mp3', 'wav', 'flac', 'ogg'].indexOf(ext) >= 0) return { icon: 'music', cls: 'ic-video' };
  if (ext === 'pdf') return { icon: 'doc', cls: 'ic-doc' };
  if (['zip', 'rar', '7z', 'tar', 'gz'].indexOf(ext) >= 0) return { icon: 'doc', cls: 'ic-doc' };
  if (['txt', 'md', 'csv', 'json', 'log'].indexOf(ext) >= 0) return { icon: 'doc', cls: 'ic-doc' };
  return { icon: 'doc', cls: 'ic-doc' };
}
export function iconFor(name: string): string {
  const k = kindFor(name);
  return svgIcon(k.icon, k.cls);
}
export function folderIconFor(e: Entry): { icon: string; cls: string } {
  const seg = (e.path || e.name || '').split('/')[0].toLowerCase();
  const byName = (e.name || '').toLowerCase();
  let key = seg;
  if (key !== 'photos' && key !== 'videos' && key !== 'docs' && key !== 'shared' && key !== 'personal') key = byName;
  if (key === 'photos' || key === 'photo' || key === 'pictures') return { icon: 'image', cls: 'ic-photo' };
  if (key === 'videos' || key === 'video' || key === 'movies') return { icon: 'video', cls: 'ic-video' };
  if (key === 'docs' || key === 'documents' || key === 'doc') return { icon: 'doc', cls: 'ic-doc' };
  if (key === 'shared') return { icon: 'users', cls: 'ic-shared' };
  if (key === 'personal') return { icon: 'lock', cls: 'ic-lock' };
  return { icon: 'folder', cls: 'ic-shared' };
}

export class ApiError extends Error {
  status: number; code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message); this.status = status; this.code = code;
  }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) { onUnauthorized = fn; }

export async function api<T = any>(path: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...opts });
  const text = await res.text();
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { /* non-JSON */ }
  if (res.status === 401) { if (onUnauthorized) onUnauthorized(); throw new ApiError(401, 'Signed out.'); }
  if (!res.ok) throw new ApiError(res.status, data.error || ('Request failed (' + res.status + ')'), data.code);
  return data as T;
}

export function apiJSON<T = any>(path: string, method: string, body: unknown): Promise<T> {
  return api<T>(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Home-App': '1' },
    body: JSON.stringify(body ?? {}),
  });
}

export function loginRedirect() {
  window.location.href = '/login.html';
}
