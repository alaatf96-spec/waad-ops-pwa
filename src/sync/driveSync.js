/**
 * Drive sync for Waad Ops.
 * Primary: Apps Script webhook (no OAuth client needed on phone).
 * Fallback: GIS drive.file token client when VITE_GOOGLE_CLIENT_ID is set.
 */
import { TEACHER_ROSTER, STUDENT_ROSTER, STAFF_ID_MERGES, RETIRED_STAFF, staffIdentityRoster } from '../data/roster.js';
import {
  getAttendanceRecord,
  saveAttendance,
  listAttendanceRecords,
  listIncidents,
  todayRiyadh,
  idbGet,
  idbSet
} from '../db/idb.js';
import {
  isWeekendDate,
  buildMarkList,
  countMarks,
  shouldUploadAttendance,
  markDirty,
  clearDirtyIfUnchanged,
  dirtyDates
} from './attendanceSyncCore.js';
import { getGoogleClientId, isGoogleConfigured } from '../auth/auth.js';
import {
  DRIVE_FOLDERS,
  DRIVE_SCOPE,
  DRIVE_LINKS,
  DEFAULT_UPLOAD_URL,
  DEFAULT_UPLOAD_TOKEN,
  IDLE_UPLOAD_MS
} from './driveConfig.js';
import { toHrProse, toHrAction } from './hrProse.js';

const TOKEN_LS = 'waad_ops_drive_token';
const META_KEY = 'driveSyncMeta';
const PENDING_KEY = 'driveSyncPending';
/** { [YYYY-MM-DD]: seq } — days with marks not yet uploaded */
const DIRTY_KEY = 'attendanceDirty';

let tokenClient = null;
let cachedToken = null;
let debounceTimer = null;
let idleTimer = null;
const listeners = new Set();

export function getDriveLinks() {
  return DRIVE_LINKS;
}

export function hasWebhookUpload() {
  return !!(DEFAULT_UPLOAD_URL && DEFAULT_UPLOAD_TOKEN && !DEFAULT_UPLOAD_URL.includes('REPLACE'));
}

export function subscribeSyncStatus(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit() {
  getSyncStatus().then((s) => listeners.forEach((fn) => fn(s)));
}

export async function getSyncStatus() {
  const meta = (await idbGet(META_KEY)) || {};
  const pending = (await idbGet(PENDING_KEY)) || { attendance: false, behavior: false };
  return {
    configured: isGoogleConfigured() || hasWebhookUpload(),
    mode: hasWebhookUpload() ? 'webhook' : isGoogleConfigured() ? 'oauth' : 'none',
    connected: hasWebhookUpload() || !!getAccessToken(),
    lastAttendanceAt: meta.lastAttendanceAt || null,
    lastBehaviorAt: meta.lastBehaviorAt || null,
    lastError: meta.lastError || null,
    pending
  };
}

function loadTokenFromSession() {
  try {
    const raw = sessionStorage.getItem(TOKEN_LS);
    if (!raw) return null;
    const t = JSON.parse(raw);
    if (!t?.access_token || !t?.expires_at) return null;
    if (Date.now() > t.expires_at - 30_000) return null;
    return t;
  } catch {
    return null;
  }
}

function saveToken(token) {
  cachedToken = token;
  if (token) sessionStorage.setItem(TOKEN_LS, JSON.stringify(token));
  else sessionStorage.removeItem(TOKEN_LS);
  emit();
}

export function getAccessToken() {
  if (cachedToken && Date.now() < cachedToken.expires_at - 30_000) return cachedToken.access_token;
  const t = loadTokenFromSession();
  cachedToken = t;
  return t?.access_token || null;
}

function loadGisScript() {
  return new Promise((resolve, reject) => {
    if (window.google?.accounts?.oauth2) {
      resolve();
      return;
    }
    const existing = document.getElementById('gis-script');
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('GIS load failed')));
      if (window.google?.accounts?.oauth2) resolve();
      return;
    }
    const s = document.createElement('script');
    s.id = 'gis-script';
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Could not load Google Identity Services'));
    document.head.appendChild(s);
  });
}

export async function connectDrive({ interactive = true } = {}) {
  if (hasWebhookUpload()) {
    emit();
    return 'webhook';
  }
  if (!isGoogleConfigured()) {
    throw new Error('Upload relay not ready yet. Use Export CSV for now.');
  }
  await loadGisScript();
  if (!window.google?.accounts?.oauth2) throw new Error('Google OAuth2 not available');

  return new Promise((resolve, reject) => {
    tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: getGoogleClientId(),
      scope: DRIVE_SCOPE,
      callback: (resp) => {
        if (resp.error) {
          reject(new Error(resp.error_description || resp.error));
          return;
        }
        const expiresIn = Number(resp.expires_in || 3600) * 1000;
        saveToken({
          access_token: resp.access_token,
          expires_at: Date.now() + expiresIn
        });
        resolve(resp.access_token);
      },
      error_callback: (err) => reject(new Error(err?.message || 'Drive auth cancelled'))
    });
    tokenClient.requestAccessToken({ prompt: interactive ? 'consent' : '' });
  });
}

export function disconnectDrive() {
  const token = getAccessToken();
  if (token && window.google?.accounts?.oauth2?.revoke) {
    window.google.accounts.oauth2.revoke(token, () => {});
  }
  saveToken(null);
}

async function ensureToken() {
  if (hasWebhookUpload()) return null;
  const t = getAccessToken();
  if (t) return t;
  return connectDrive({ interactive: true });
}

async function findFileInFolder(folderId, name) {
  const token = await ensureToken();
  const q = encodeURIComponent(
    `name='${name.replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed=false`
  );
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=5&spaces=drive`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) throw new Error(`Drive search failed: ${res.status}`);
  const data = await res.json();
  return data.files?.[0] || null;
}

export async function uploadOrUpdateFile({ folderId, name, blob, mimeType }) {
  const existing = await findFileInFolder(folderId, name);
  const metadata = existing
    ? { name, mimeType }
    : { name, mimeType, parents: [folderId] };
  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json' })
  );
  form.append('file', blob);

  const token = await ensureToken();
  const url = existing
    ? `https://www.googleapis.com/upload/drive/v3/files/${existing.id}?uploadType=multipart`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';
  const res = await fetch(url, {
    method: existing ? 'PATCH' : 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Upload failed: ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json();
}

function buildWebhookPayload({ kind, name, content, mimeType, date, rows, fields }) {
  const payload = {
    token: DEFAULT_UPLOAD_TOKEN,
    kind,
    name,
    content,
    mimeType: mimeType || 'text/csv'
  };
  if (date) payload.date = date;
  if (rows) payload.rows = rows;
  if (fields && typeof fields === 'object') {
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) payload[k] = v;
    }
  }
  return payload;
}

function parseWebhookResponse(text, name) {
  if (!text) return { ok: true, name, unverified: true };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // Non-JSON body (HTML page) — not proof of a save; the caller verifies by reading back.
    return { ok: true, name, unverified: true };
  }
  // A readable refusal from the server is never treated as a save.
  if (!data || !data.ok) throw new Error((data && data.error) || 'Upload relay failed');
  return data;
}

/**
 * Upload via Apps Script webhook.
 * Prefer reading JSON when CORS/redirect allows; never treat opaque 302 as verified success.
 * Use keepalive for leave-site / pagehide so mobile browsers do not kill the request.
 */
async function uploadViaWebhook({ kind, name, content, mimeType, date, rows, keepalive = false, fields }) {
  if (!hasWebhookUpload()) throw new Error('Webhook not configured');
  const payload = buildWebhookPayload({ kind, name, content, mimeType, date, rows, fields });
  const body = JSON.stringify(payload);

  // Leave-site path: sendBeacon first (most reliable on mobile pagehide), then keepalive fetch.
  if (keepalive) {
    let beaconOk = false;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        beaconOk = navigator.sendBeacon(
          DEFAULT_UPLOAD_URL,
          new Blob([body], { type: 'text/plain;charset=utf-8' })
        );
      }
    } catch { /* fall through */ }
    try {
      const res = await fetch(DEFAULT_UPLOAD_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body,
        keepalive: true,
        mode: 'cors',
        redirect: 'follow'
      });
      if (res.type === 'opaque' || res.type === 'opaqueredirect') {
        return { ok: true, name, unverified: true, via: beaconOk ? 'beacon+opaque' : 'keepalive-opaque' };
      }
      if (res.ok) {
        const text = await res.text().catch(() => '');
        return { ...parseWebhookResponse(text, name), via: 'keepalive' };
      }
      // Non-OK but beacon may have delivered
      if (beaconOk) return { ok: true, name, unverified: true, via: 'beacon' };
      const text = await res.text().catch(() => '');
      throw new Error(`Upload relay HTTP ${res.status}: ${text.slice(0, 160)}`);
    } catch (e) {
      if (beaconOk) return { ok: true, name, unverified: true, via: 'beacon' };
      // Last resort no-cors keepalive (always opaque)
      try {
        await fetch(DEFAULT_UPLOAD_URL, {
          method: 'POST',
          body,
          keepalive: true,
          mode: 'no-cors'
        });
        return { ok: true, name, unverified: true, via: 'no-cors-keepalive' };
      } catch {
        throw e;
      }
    }
  }

  // Normal path: follow redirects and require JSON ok when readable.
  const res = await fetch(DEFAULT_UPLOAD_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body,
    redirect: 'follow'
  });
  if (res.type === 'opaque' || res.type === 'opaqueredirect') {
    // CORS blocked body — request may have succeeded; mark unverified pending clear only if status path worked server-side.
    // Retry once with redirect:manual to distinguish transport failure from opaque success.
    const manual = await fetch(DEFAULT_UPLOAD_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body,
      redirect: 'manual'
    });
    if (manual.type === 'opaqueredirect' || manual.status === 0 || manual.status === 302 || manual.status === 301) {
      return { ok: true, name, unverified: true, via: 'opaque-302' };
    }
    if (!manual.ok) {
      const text = await manual.text().catch(() => '');
      throw new Error(`Upload relay HTTP ${manual.status}: ${text.slice(0, 160)}`);
    }
    return parseWebhookResponse(await manual.text().catch(() => ''), name);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Upload relay HTTP ${res.status}: ${text.slice(0, 160)}`);
  }
  return parseWebhookResponse(await res.text(), name);
}

function csvEscape(c) {
  return `"${String(c ?? '').replace(/"/g, '""')}"`;
}

/** Active roster, plus retired staff who still have a mark on this day (keeps t38 history in CSV). */
function attendancePeopleForDay(marks) {
  const extra = RETIRED_STAFF.filter((p) => marks && String(marks[p.id] || '').trim());
  return TEACHER_ROSTER.concat(extra);
}

export function buildAttendanceRows(date, marks, markTimes = {}) {
  return attendancePeopleForDay(marks).map((p) => ({
    date,
    id: p.id,
    name: p.name,
    role: p.role,
    grade: p.grade || '',
    status: marks[p.id] || '',
    markedAt: (marks[p.id] && markTimes[p.id]) || ''
  }));
}

export function buildAttendanceCsv(date, marks, markTimes = {}) {
  const header = ['Date', 'ID', 'Name', 'Role', 'Grade', 'Status', 'MarkedAt'];
  const rows = attendancePeopleForDay(marks).map((p) => [
    date,
    p.id,
    p.name,
    p.role,
    p.grade || '',
    marks[p.id] || '',
    (marks[p.id] && markTimes[p.id]) || ''
  ]);
  return '\uFEFF' + [header, ...rows].map((r) => r.map(csvEscape).join(',')).join('\r\n');
}

export function buildIncidentsCsv(incidents) {
  const header = [
    'ID', 'Date', 'StudentID', 'StudentName', 'Grade', 'Color',
    'Type', 'Consequence', 'Pledge', 'HasPhoto', 'CreatedAt'
  ];
  const rows = incidents.map((inc) => {
    const s = STUDENT_ROSTER.find((x) => x.id === inc.studentId);
    return [
      inc.id, inc.date, inc.studentId, s?.name || '', s?.grade || '', s?.color || '',
      inc.type, inc.consequence, inc.pledge || '', inc.photoDataUrl ? 'yes' : 'no', inc.createdAt || ''
    ];
  });
  return '\uFEFF' + [header, ...rows].map((r) => r.map(csvEscape).join(',')).join('\r\n');
}

async function setMeta(patch) {
  const meta = (await idbGet(META_KEY)) || {};
  await idbSet(META_KEY, { ...meta, ...patch });
  emit();
}

async function setPending(patch) {
  const pending = (await idbGet(PENDING_KEY)) || { attendance: false, behavior: false };
  await idbSet(PENDING_KEY, { ...pending, ...patch });
  emit();
}

async function getDirtyMap() {
  return (await idbGet(DIRTY_KEY)) || {};
}

/** Days that have local changes waiting to upload. */
export async function getDirtyAttendanceDates() {
  return dirtyDates(await getDirtyMap());
}

/**
 * Record one tap: update the mark + its own timestamp, flag the day dirty.
 * This is the ONLY thing that makes attendance eligible for auto-upload.
 */
export async function recordAttendanceMark(date, personId, status) {
  const rec = (await getAttendanceRecord(date)) || {};
  const marks = { ...(rec.marks || {}), [personId]: status };
  const markTimes = { ...(rec.markTimes || {}), [personId]: new Date().toISOString() };
  await saveAttendance(date, marks, markTimes);
  await idbSet(DIRTY_KEY, markDirty(await getDirtyMap(), date));
  await setPending({ attendance: true });
  return marks;
}

async function refreshAttendancePending() {
  const left = dirtyDates(await getDirtyMap());
  await setPending({ attendance: left.length > 0 });
}

/**
 * Upload one day's marks — only if the day has marks, is not a weekend, and has
 * unsent changes (or the user pressed Sync now). Returns { skipped, reason } when
 * nothing was sent; no network request is made in that case.
 */
export async function syncAttendanceNow(date = todayRiyadh(), { keepalive = false, manual = false } = {}) {
  try {
    const rec = (await getAttendanceRecord(date)) || {};
    const marks = rec.marks || {};
    const markTimes = rec.markTimes || {};
    const dirtyMap = await getDirtyMap();
    const seqAtSend = dirtyMap[date];
    const gate = shouldUploadAttendance({ date, marks, dirty: !!seqAtSend, manual });
    if (!gate.ok) {
      if (gate.reason !== 'not-dirty' && seqAtSend) {
        // Nothing sendable for this day (weekend / zero marks): drop the flag.
        await idbSet(DIRTY_KEY, clearDirtyIfUnchanged(dirtyMap, date, seqAtSend));
      }
      await refreshAttendancePending();
      return { ok: true, skipped: true, reason: gate.reason, date };
    }

    const csv = buildAttendanceCsv(date, marks, markTimes);
    const name = `assembly-attendance-${date}.csv`;
    let file;
    if (hasWebhookUpload()) {
      const markList = buildMarkList(marks, markTimes, staffIdentityRoster(), rec.updatedAt);
      file = await uploadViaWebhook({
        kind: 'attendance',
        name,
        content: csv,
        mimeType: 'text/csv',
        date,
        rows: buildAttendanceRows(date, marks, markTimes),
        keepalive,
        fields: {
          schema: 2,
          marks: markList,
          markedCount: countMarks(marks),
          sentAt: new Date().toISOString()
        }
      });
    } else {
      // No direct-to-Drive overwrite for attendance: only the Apps Script merge path is safe.
      // Marks stay on the phone (dirty) until the relay is configured.
      throw new Error('Upload relay not configured — marks kept on this device');
    }
    // Saved only when the Sheet confirms it: read the day back and check every mark is there.
    if (!keepalive) {
      const check = await verifyDayInSheet(date, marks);
      if (check === false) throw new Error('Not confirmed by the Sheet yet — kept on this phone, retrying');
      if (check === null && file.unverified) throw new Error('Save not confirmed — kept on this phone, retrying');
    } else if (file.unverified) {
      return file; // leave-site beacon: stays dirty until a later verified sync
    }
    await idbSet(DIRTY_KEY, clearDirtyIfUnchanged(await getDirtyMap(), date, seqAtSend));
    await refreshAttendancePending();
    await setMeta({
      lastVerifiedAt: new Date().toISOString(),
      lastAttendanceAt: new Date().toISOString(),
      lastError: null,
      lastAttendanceFileId: file.fileId || file.id || file.spreadsheetId || null,
      lastAttendanceUnverified: !!file.unverified,
      lastAttendanceVia: file.via || null
    });
    return file;
  } catch (e) {
    await setPending({ attendance: true });
    await setMeta({ lastError: e.message || String(e) });
    throw e;
  }
}

/** Upload every day that has unsent changes (skips weekends / empty days). */
export async function syncPendingAttendance({ keepalive = false } = {}) {
  const results = [];
  for (const d of dirtyDates(await getDirtyMap())) {
    results.push(await syncAttendanceNow(d, { keepalive }));
  }
  return results;
}

export async function syncBehaviorNow(date = todayRiyadh()) {
  try {
    const incidents = await listIncidents();
    if (!incidents.length) {
      await setPending({ behavior: false });
      return { ok: true, skipped: true, reason: 'no-incidents' };
    }
    const csv = buildIncidentsCsv(incidents);
    const name = `behavior-incidents-${date}.csv`;
    let file;
    if (hasWebhookUpload()) {
      file = await uploadViaWebhook({ kind: 'behavior', name, content: csv, mimeType: 'text/csv' });
      const slim = incidents.map((inc) => {
        const student = STUDENT_ROSTER.find((x) => x.id === inc.studentId);
        return buildIncidentPayload(inc, student);
      });
      await uploadViaWebhook({
        kind: 'behavior-incidents-batch',
        name: `behavior-incidents-${date}.json`,
        content: JSON.stringify(slim, null, 2),
        mimeType: 'application/json'
      });
    } else {
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      file = await uploadOrUpdateFile({
        folderId: DRIVE_FOLDERS.behavior || DRIVE_FOLDERS.appExports,
        name,
        blob,
        mimeType: 'text/csv'
      });
    }
    await setPending({ behavior: false });
    await setMeta({ lastBehaviorAt: new Date().toISOString(), lastError: null, lastBehaviorFileId: file.fileId || file.id });
    return file;
  } catch (e) {
    await setPending({ behavior: true });
    await setMeta({ lastError: e.message || String(e) });
    throw e;
  }
}

/** Upload both attendance + behavior (used by Upload button + idle). */

/** Single incident payload for long-term Drive append / reports */
export function buildIncidentPayload(incident, student) {
  // Standing rule: always HR/professional prose before Drive append.
  const rawDetails = incident.pledge || incident.details || '';
  const rawAction = incident.consequence || incident.action || '';
  return {
    studentId: incident.studentId,
    waadId: student?.waadId || incident.studentId || '',
    name: student?.name || '',
    grade: student?.grade || '',
    section: student?.color || '',
    color: student?.color || '',
    date: incident.date,
    category: incident.type || incident.category || '',
    details: toHrProse(rawDetails),
    action: toHrAction(rawAction),
    pledge: toHrProse(incident.pledge || ''),
    id: incident.id,
    createdAt: incident.createdAt || null,
    hasPhoto: !!(incident.photoDataUrl)
  };
}

/** Upload one behavior incident (kind: behavior-incident) via webhook when available */
export async function uploadBehaviorIncident(incident) {
  const student = STUDENT_ROSTER.find((x) => x.id === incident.studentId);
  const payload = buildIncidentPayload(incident, student);
  const name = `behavior-incident-${incident.date || 'na'}-${(incident.id || '').slice(0, 8)}.json`;
  if (hasWebhookUpload()) {
    return uploadViaWebhook({
      kind: 'behavior-incident',
      name,
      content: JSON.stringify(payload, null, 2),
      mimeType: 'application/json'
    });
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  return uploadOrUpdateFile({
    folderId: DRIVE_FOLDERS.behavior || DRIVE_FOLDERS.appExports,
    name,
    blob,
    mimeType: 'application/json'
  });
}

/** POST teacher-ratings via webhook (Staff HR Doc bars). */
export async function uploadTeacherRatings(payload) {
  if (!hasWebhookUpload()) throw new Error('Webhook not configured');
  const name = `teacher-ratings-${(payload.teacherName || 'na').replace(/\s+/g, '_')}.json`;
  return uploadViaWebhook({
    kind: 'teacher-ratings',
    name,
    content: JSON.stringify(payload, null, 2),
    mimeType: 'application/json',
    fields: {
      teacherName: payload.teacherName,
      teacherId: payload.teacherId,
      role: payload.role,
      classroom: payload.classroom,
      betweenClass: payload.betweenClass,
      duty: payload.duty,
      recordedBy: payload.recordedBy
    }
  });
}

/** POST teacher-note via webhook (section + chronological log). */
export async function uploadTeacherNote(payload) {
  if (!hasWebhookUpload()) throw new Error('Webhook not configured');
  const name = `teacher-note-${(payload.teacherName || 'na').replace(/\s+/g, '_')}-${Date.now()}.json`;
  return uploadViaWebhook({
    kind: 'teacher-note',
    name,
    content: JSON.stringify(payload, null, 2),
    mimeType: 'application/json',
    date: payload.date,
    fields: {
      teacherName: payload.teacherName,
      teacherId: payload.teacherId,
      noteType: payload.noteType,
      text: toHrProse(payload.text || ''),
      details: toHrProse(payload.text || payload.details || ''),
      action: toHrAction(payload.action || ''),
      recordedBy: payload.recordedBy,
      date: payload.date,
      role: payload.role
    }
  });
}

/**
 * manual=true  → the user pressed an Upload / Sync button: today's marks (if any)
 *                plus any unsent days, and behavior.
 * manual=false → automatic (lock, back-to-home, idle): only unsent changes.
 */
export async function uploadAllNow({ manual = false } = {}) {
  const pending = (await idbGet(PENDING_KEY)) || {};
  const att = await syncPendingAttendance();
  if (manual) {
    const today = todayRiyadh();
    if (!att.some((r) => r && r.date === today && !r.skipped)) {
      att.push(await syncAttendanceNow(today, { manual: true }));
    }
  }
  const beh = manual || pending.behavior ? await syncBehaviorNow() : { skipped: true, reason: 'not-dirty' };
  return { att, beh };
}

/** Short debounce for rapid taps; attendance UI prefers syncAttendanceNow immediately. */
export function scheduleDriveSync(kind) {
  setPending(kind === 'behavior' ? { behavior: true } : { attendance: true });
  if (!hasWebhookUpload() && !getAccessToken()) {
    emit();
    bumpIdleTimer();
    return;
  }
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(async () => {
    try {
      if (kind === 'behavior') await syncBehaviorNow();
      else await syncPendingAttendance();
    } catch { /* status recorded */ }
  }, 400);
  bumpIdleTimer();
}

/**
 * Leave-site / pagehide flush: keepalive + sendBeacon so mobile does not kill the POST.
 * Prefer calling on visibilitychange hidden BEFORE the page is torn down.
 */
export async function flushSyncKeepalive() {
  if (!hasWebhookUpload() && !getAccessToken()) {
    return { ok: false, skipped: true };
  }
  const pending = (await idbGet(PENDING_KEY)) || {};
  const results = {};
  try {
    if (hasWebhookUpload()) {
      // Only days with unsent marks — opening/closing the app never uploads by itself.
      results.att = await syncPendingAttendance({ keepalive: true });
      // Behavior batch is larger; still try keepalive for pending behavior
      if (pending.behavior) {
        try {
          results.beh = await syncBehaviorNow();
        } catch (e) {
          results.behError = e.message || String(e);
        }
      }
    } else {
      results.att = await syncPendingAttendance();
      if (pending.behavior) results.beh = await syncBehaviorNow();
    }
    return { ok: true, ...results };
  } catch (e) {
    await setPending({ attendance: true });
    await setMeta({ lastError: e.message || String(e) });
    throw e;
  }
}

/** After 5 minutes of no taps, retry ONLY unsent changes (never an empty/unchanged day). */
export function bumpIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    try {
      if (!hasWebhookUpload() && !getAccessToken()) return;
      const pending = (await idbGet(PENDING_KEY)) || {};
      const dirty = dirtyDates(await getDirtyMap());
      if (!dirty.length && !pending.behavior) return;
      const res = await uploadAllNow();
      const sent = (res.att || []).some((r) => r && !r.skipped) || (res.beh && !res.beh.skipped);
      if (sent) toast('Uploaded to Drive (idle 5 min)');
    } catch (e) {
      toast(e.message || 'Idle upload failed');
    }
  }, IDLE_UPLOAD_MS);
}

export function startIdleUploadWatcher() {
  const reset = () => {
    // Do not reset idle on hide — leave-site flush in main.js must run unimpeded.
    if (evIsHidden()) return;
    bumpIdleTimer();
  };
  ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => {
    document.addEventListener(ev, reset, { passive: true });
  });
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.visibilityState === 'visible') bumpIdleTimer();
    },
    { passive: true }
  );
  bumpIdleTimer();
}

function evIsHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function toast(msg) {
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2800);
}

export async function renderSync(root) {
  const wrap = document.createElement('section');
  wrap.className = 'panel sync-panel';
  wrap.innerHTML = `
    <header class="panel-head">
      <div>
        <h2>Drive sync</h2>
        <p class="muted">Uploads attendance + behavior to Waad Ops Drive</p>
      </div>
    </header>
    <div class="sync-status card-form" id="sync-status"></div>
    <div class="form-actions" style="flex-wrap:wrap;gap:8px;margin-top:12px">
      <button type="button" class="btn btn-primary" id="sync-upload">Upload to Drive</button>
      <button type="button" class="btn btn-secondary" id="sync-connect">Connect (OAuth)</button>
      <button type="button" class="btn btn-secondary" id="sync-disconnect">Disconnect</button>
    </div>
    <p class="muted" style="margin-top:12px" id="sync-msg"></p>
    <p class="muted">Attendance uploads only after you mark someone (never on weekends or empty days). Unsent marks retry on leave and after 5 idle minutes.</p>
    <p class="muted"><a href="${DRIVE_LINKS.attendance || DRIVE_LINKS.dailyCsv}" target="_blank" rel="noopener">Attendance</a>
      · <a href="${DRIVE_LINKS.behavior}" target="_blank" rel="noopener">Behavior</a></p>
  `;
  root.appendChild(wrap);
  const statusEl = wrap.querySelector('#sync-status');
  const msgEl = wrap.querySelector('#sync-msg');

  async function paint() {
    const s = await getSyncStatus();
    statusEl.innerHTML = `
      <p><strong>Mode:</strong> ${s.mode}</p>
      <p><strong>Ready:</strong> ${s.connected ? 'yes' : 'no'}</p>
      <p><strong>Last attendance:</strong> ${s.lastAttendanceAt || '—'}</p>
      <p><strong>Last behavior:</strong> ${s.lastBehaviorAt || '—'}</p>
      ${s.lastError ? `<p class="err">${escapeHtml(s.lastError)}</p>` : ''}
    `;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  wrap.querySelector('#sync-upload').addEventListener('click', async () => {
    msgEl.textContent = 'Uploading…';
    msgEl.className = 'muted';
    try {
      await uploadAllNow({ manual: true });
      msgEl.textContent = 'Uploaded to Drive (days with no marks and weekends are never uploaded).';
      msgEl.className = 'ok';
      await paint();
    } catch (e) {
      msgEl.textContent = e.message || String(e);
      msgEl.className = 'err';
      await paint();
    }
  });

  wrap.querySelector('#sync-connect').addEventListener('click', async () => {
    try {
      await connectDrive({ interactive: true });
      msgEl.textContent = hasWebhookUpload() ? 'Webhook already ready.' : 'Drive connected.';
      msgEl.className = 'ok';
      await paint();
    } catch (e) {
      msgEl.textContent = e.message || String(e);
      msgEl.className = 'err';
    }
  });

  wrap.querySelector('#sync-disconnect').addEventListener('click', async () => {
    disconnectDrive();
    msgEl.textContent = 'Disconnected OAuth token.';
    await paint();
  });

  subscribeSyncStatus(() => paint());
  await paint();
}


/* ------------------------------------------------------------------ *
 * Oct 2026 reliability layer: the Google Sheet is the source of truth.
 * - every tap is uploaded at once and only counts as saved after a read-back
 * - unsent taps stay queued on the phone and retry every 30 s and when online
 * - opening a day loads it from the Sheet, so nothing lives only on the device
 * - old device-only history is replayed once, filling blanks only
 * ------------------------------------------------------------------ */

let serverInfoCache = null;
export async function getServerInfo() {
  if (serverInfoCache) return serverInfoCache;
  const res = await fetch(DEFAULT_UPLOAD_URL, { redirect: 'follow' });
  serverInfoCache = await res.json();
  return serverInfoCache;
}

/** Marks stored in the Sheet for a day: { id: {status, markedAt} } — throws on network error. */
export async function fetchServerDay(date) {
  const u = `${DEFAULT_UPLOAD_URL}?action=attendanceDay&date=${encodeURIComponent(date)}&token=${encodeURIComponent(DEFAULT_UPLOAD_TOKEN)}`;
  const res = await fetch(u, { redirect: 'follow' });
  const data = await res.json();
  if (!data || !data.ok || !Array.isArray(data.marks)) return null; // server without read-back support
  const out = {};
  for (const m of data.marks) out[m.id] = { status: m.status, markedAt: m.markedAt || '' };
  return out;
}

/** true = every local mark is in the Sheet; false = something missing; null = cannot check. */
export async function verifyDayInSheet(date, marks) {
  let server;
  try {
    server = await fetchServerDay(date);
  } catch {
    return null;
  }
  if (!server) return null;
  for (const [id, st] of Object.entries(marks || {})) {
    if (!st) continue;
    const cid = STAFF_ID_MERGES[id] || id;
    if (!server[cid] || !server[cid].status) return false;
  }
  return true;
}

/**
 * Load the day from the Sheet into the phone. Server statuses win, except for marks
 * on this phone that have not been confirmed yet (those are still queued to upload).
 */
export async function pullServerDay(date) {
  const server = await fetchServerDay(date);
  if (!server) return null;
  const rec = (await getAttendanceRecord(date)) || {};
  const marks = { ...(rec.marks || {}) };
  const markTimes = { ...(rec.markTimes || {}) };
  const dirty = !!(await getDirtyMap())[date];
  let changed = false;
  for (const [id, v] of Object.entries(server)) {
    if (!v.status) continue;
    if (dirty && marks[id]) continue; // unsent local tap — it will be uploaded
    if (marks[id] !== v.status) {
      marks[id] = v.status;
      if (v.markedAt) markTimes[id] = v.markedAt;
      changed = true;
    }
  }
  if (changed) await saveAttendance(date, marks, markTimes);
  return marks;
}

/** Fold retired IDs (t42 -> t01) in every local day; the kept record wins, the old one only fills a blank. */
async function migrateLocalStaffIds() {
  for (const rec of await listAttendanceRecords()) {
    const marks = { ...(rec.marks || {}) };
    const times = { ...(rec.markTimes || {}) };
    let changed = false;
    for (const [oldId, newId] of Object.entries(STAFF_ID_MERGES)) {
      if (!(oldId in marks)) continue;
      if (!marks[newId] && marks[oldId]) {
        marks[newId] = marks[oldId];
        if (times[oldId]) times[newId] = times[oldId];
      }
      delete marks[oldId];
      delete times[oldId];
      changed = true;
    }
    if (changed) await saveAttendance(rec.date, marks, times);
  }
}

const REPLAY_KEY = 'legacyReplayV4';
/**
 * One-time: send every day stored on this phone to the Sheet with fillOnly=true, so days that
 * were wiped in Drive (e.g. 27 Sep, 4 Oct, 19 Oct) get their statuses back without overriding
 * anything already in the Sheet. Runs only against a server that supports fillOnly (v4+).
 */
export async function replayLocalHistoryOnce() {
  const done = (await idbGet(REPLAY_KEY)) || {};
  let info;
  try { info = await getServerInfo(); } catch { return { skipped: 'offline' }; }
  if (!info || Number(info.attendanceMerge) < 4) return { skipped: 'server-not-ready' };
  await migrateLocalStaffIds();
  const today = todayRiyadh();
  const results = [];
  for (const rec of await listAttendanceRecords()) {
    const d = rec.date;
    if (done[d] || d > today || isWeekendDate(d) || countMarks(rec.marks) === 0) continue;
    try {
      const markList = buildMarkList(rec.marks, rec.markTimes || {}, staffIdentityRoster(), rec.updatedAt);
      const r = await uploadViaWebhook({
        kind: 'attendance',
        name: `assembly-attendance-${d}.csv`,
        content: '',
        mimeType: 'text/csv',
        date: d,
        fields: { schema: 2, marks: markList, fillOnly: true, replay: 'device-history-v4', sentAt: new Date().toISOString() }
      });
      if (r && !r.unverified) { done[d] = new Date().toISOString(); results.push({ date: d, applied: r.applied || 0 }); }
    } catch (e) {
      results.push({ date: d, error: e.message || String(e) });
    }
  }
  await idbSet(REPLAY_KEY, done);
  return { results };
}

let retryTimer = null;
/** Keep retrying queued taps: every 30 s while anything is pending, and as soon as the phone is back online. */
export function startReliableSync() {
  const tick = async () => {
    try {
      if ((await getDirtyAttendanceDates()).length) await syncPendingAttendance();
    } catch { /* stays queued; next tick retries */ }
  };
  if (!retryTimer) retryTimer = setInterval(tick, 30000);
  if (typeof window !== 'undefined') window.addEventListener('online', tick);
  replayLocalHistoryOnce().catch(() => {});
  tick();
}
