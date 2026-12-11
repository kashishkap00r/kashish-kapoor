// Google Drive as the video calendar's storage. You edit on your laptop and put each finished
// video in the "Edited" folder inside "kashishkapoor.com videos" in Drive, named after the
// planner video (its note's slug, like foxconn-ai-servers.mp4). The site finds it there by
// name, links it to the video, and the posting job reads it from Drive at post time. The site
// only reads: it never changes or deletes anything in Drive.
//
// Env (Cloudflare Pages → Settings): the same Google OAuth client as YouTube
//   YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET   with a second redirect address, .../admin/api/drive/callback
//   ADMIN_KV                                    holds the Drive login and the folders' ids
//
// Scope: drive.readonly, because the files are put there by you, not by this site. Connect it
// with the separate Google account that holds the videos folder, not your main one.

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN } from './notes-core.mjs';

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/drive/v3';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const REDIRECT_URI = `${ADMIN_ORIGIN}/admin/api/drive/callback`;
const LOGIN_KEY = 'drive:login';
const FOLDER_KEY = 'drive:folder';
export const FOLDER_NAME = 'kashishkapoor.com videos';
export const EDITED_NAME = 'Edited';
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const RECONNECT = { drive: 'reconnect' };
/** A Drive file id, as Drive gives them. */
export const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;

export const isSetUp = (env) => !!(env.YOUTUBE_CLIENT_ID && env.YOUTUBE_CLIENT_SECRET && env.ADMIN_KV);
function needSetup(env) {
  if (!env.YOUTUBE_CLIENT_ID || !env.YOUTUBE_CLIENT_SECRET) throw new HttpError(503, 'Google Drive is not set up yet: add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET (your Google OAuth client) in Cloudflare.');
  if (!env.ADMIN_KV) throw new HttpError(503, 'Google Drive needs the ADMIN_KV storage binding in Cloudflare.');
}
export const fileLink = (id) => `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;
export const folderLink = (id) => `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`;

export async function connectUrl(env) {
  needSetup(env);
  const state = crypto.randomUUID();
  await env.ADMIN_KV.put(`drive:state:${state}`, '1', { expirationTtl: 600 });
  const q = new URLSearchParams({
    client_id: env.YOUTUBE_CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPE,
    access_type: 'offline', prompt: 'consent', state,
  });
  return `${AUTHORIZE}?${q}`;
}

async function tokenCall(env, form) {
  const r = await fetch(TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.YOUTUBE_CLIENT_ID, client_secret: env.YOUTUBE_CLIENT_SECRET, ...form }),
  });
  const tok = await r.json().catch(() => ({}));
  return { ok: r.ok && !!tok.access_token, tok, status: r.status };
}

export async function finishConnect(env, params) {
  needSetup(env);
  if (params.get('error')) throw new HttpError(400, `Google said no: ${params.get('error')}`);
  const state = params.get('state') || '';
  const code = params.get('code') || '';
  if (!state || !code || !(await env.ADMIN_KV.get(`drive:state:${state}`))) {
    throw new HttpError(400, 'This Google Drive sign-in is old or was not started from your admin. Press Connect again.');
  }
  await env.ADMIN_KV.delete(`drive:state:${state}`);
  const { ok, tok, status } = await tokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI });
  if (!ok) throw new HttpError(502, `Google refused the sign-in: ${tok.error_description || tok.error || status}`);
  if (!tok.refresh_token) throw new HttpError(502, 'Google did not give a lasting login. Remove the app from your Google account’s third-party access, then connect again.');
  if (!/auth\/drive(\.readonly)?(\s|$)/.test(String(tok.scope || SCOPE))) throw new HttpError(400, 'Drive access was not ticked on Google’s screen. Connect again and allow it.');
  const login = { token: tok.access_token, refresh: tok.refresh_token, expiresAt: Date.now() + (Number(tok.expires_in) || 3600) * 1000 };
  const about = await (await call(env, login, 'GET', `${API}/about?fields=user(displayName,emailAddress)`)).json().catch(() => ({}));
  Object.assign(login, { name: about?.user?.displayName || '', email: about?.user?.emailAddress || '' });
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(login));
  return { name: login.email || login.name };
}

async function readLogin(env) {
  try { return JSON.parse((await env.ADMIN_KV.get(LOGIN_KEY)) || 'null'); } catch { return null; }
}
async function readFolder(env) {
  try { return JSON.parse((await env.ADMIN_KV.get(FOLDER_KEY)) || 'null'); } catch { return null; }
}

export async function loginStatus(env) {
  if (!isSetUp(env)) return { setup: false, connected: false };
  const login = await readLogin(env);
  if (!login?.refresh) return { setup: true, connected: false };
  const folder = await readFolder(env);
  return { setup: true, connected: !login.broken, broken: !!login.broken, name: login.email || login.name, folder: folder?.edited ? folderLink(folder.edited) : '' };
}

/** The login with a fresh access token. */
export async function requireLogin(env) {
  needSetup(env);
  const login = await readLogin(env);
  if (!login?.refresh || login.broken) throw new HttpError(409, 'Connect Google Drive first: it is where the videos are kept.', RECONNECT);
  if (login.expiresAt > Date.now() + 60_000) return login;
  const { ok, tok } = await tokenCall(env, { grant_type: 'refresh_token', refresh_token: login.refresh });
  if (!ok) {
    if (tok.error === 'invalid_grant') {
      await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify({ ...login, broken: true }));
      throw new HttpError(409, 'Google ended the Drive login. Press Connect Google Drive, then retry.', RECONNECT);
    }
    throw new HttpError(503, 'Google did not renew the Drive login just now. It will try again.');
  }
  const fresh = { ...login, token: tok.access_token, expiresAt: Date.now() + (Number(tok.expires_in) || 3600) * 1000 };
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(fresh));
  return fresh;
}

async function call(env, login, method, url, { body, headers = {}, raw, ok = [] } = {}) {
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${login.token}`, ...(body ? { 'Content-Type': 'application/json; charset=UTF-8' } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  if (r.ok || ok.includes(r.status)) return r;
  const j = await r.json().catch(() => ({}));
  const reason = j?.error?.errors?.[0]?.reason || '';
  const msg = j?.error?.message || r.statusText;
  if (r.status === 401) throw new HttpError(409, 'Google Drive no longer accepts the login. Press Connect Google Drive, then retry.', RECONNECT);
  if (r.status === 404) throw new HttpError(410, 'The video file is gone from Google Drive (deleted, or moved out of the Edited folder). Put it back, then retry.');
    if (r.status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') throw new HttpError(503, 'Google Drive is busy just now. Try again in a minute.');
  if (r.status >= 500) throw new HttpError(503, `Google Drive error ${r.status}: ${msg}`);
  throw new HttpError(502, `Google Drive error ${r.status}: ${msg}`);
}

const quote = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
async function list(env, login, q, fields = 'files(id,name)') {
  const url = `${API}/files?${new URLSearchParams({ q, fields: `nextPageToken,${fields}`, pageSize: '200', orderBy: 'modifiedTime desc', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' })}`;
  return ((await (await call(env, login, 'GET', url)).json().catch(() => ({})))?.files) || [];
}

/**
 * The Edited folder's id: "Edited" inside "kashishkapoor.com videos". Remembered, and looked
 * up again if it was moved or deleted. Throws a plain message when it isn't there.
 */
export async function editedFolder(env, login) {
  const saved = await readFolder(env);
  if (saved?.edited) {
    const r = await call(env, login, 'GET', `${API}/files/${encodeURIComponent(saved.edited)}?fields=id,trashed,name&supportsAllDrives=true`, { ok: [404] });
    const f = r.status === 404 ? null : await r.json().catch(() => null);
    if (f?.id && !f.trashed && f.name === EDITED_NAME) return saved.edited;
  }
  const roots = await list(env, login, `name = ${quote(FOLDER_NAME)} and mimeType = ${quote(FOLDER_TYPE)} and trashed = false`);
  for (const root of roots) {
    const [edited] = await list(env, login, `${quote(root.id)} in parents and name = ${quote(EDITED_NAME)} and mimeType = ${quote(FOLDER_TYPE)} and trashed = false`);
    if (edited?.id) {
      await env.ADMIN_KV.put(FOLDER_KEY, JSON.stringify({ root: root.id, edited: edited.id }));
      return edited.id;
    }
  }
  throw new HttpError(404, `There is no "${EDITED_NAME}" folder inside "${FOLDER_NAME}" in this Google Drive (${(await readLogin(env))?.email || 'the connected account'}).`);
}

/** The videos in the Edited folder, newest first: [{ id, name, size, type, modified }]. */
export async function editedVideos(env, login) {
  const folder = await editedFolder(env, login);
  const files = await list(env, login, `${quote(folder)} in parents and trashed = false and mimeType != ${quote(FOLDER_TYPE)}`, 'files(id,name,size,mimeType,modifiedTime)');
  return files.filter((f) => DRIVE_ID.test(f.id || '')).map((f) => ({
    id: f.id, name: String(f.name || ''), size: Number(f.size) || 0, type: String(f.mimeType || ''), modified: Date.parse(f.modifiedTime) || 0,
  }));
}

/** The file's details. */
export async function fileInfo(env, login, id) {
  if (!DRIVE_ID.test(String(id || ''))) throw new HttpError(400, 'That is not a Drive file.');
  return (await call(env, login, 'GET', `${API}/files/${encodeURIComponent(id)}?fields=id,name,size,mimeType,trashed,parents`)).json();
}

/**
 * Reads the file, or a byte range of it. Returns Drive's response (its body streams).
 * range: { offset, length } or undefined for the whole file.
 */
export async function read(env, login, id, range) {
  if (!DRIVE_ID.test(String(id || ''))) throw new HttpError(400, 'That is not a Drive file.');
  const headers = range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {};
  const r = await call(env, login, 'GET', `${API}/files/${encodeURIComponent(id)}?alt=media`, { headers });
  if (range && r.status !== 206) {
    // Drive sent the whole file: cut the piece out here (only happens for small files).
    const all = new Uint8Array(await r.arrayBuffer());
    return new Response(all.slice(range.offset, range.offset + range.length), { status: 206 });
  }
  return r;
}
