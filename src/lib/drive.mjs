// Google Drive as the video calendar's storage: each edited video you upload in the planner
// goes into one folder in your Drive ("kashishkapoor.com videos"), and the posting job reads
// it from there. Drive stays the main copy: removing a video from the planner never deletes
// the file from Drive.
//
// Env (Cloudflare Pages → Settings): the same Google OAuth client as YouTube
//   YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET   with a second redirect address, .../admin/api/drive/callback
//   ADMIN_KV                                    holds the Drive login and the folder's id
//
// Scope: drive.file, so this app sees only the files and the folder it made itself, not the
// rest of your Drive.

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN } from './notes-core.mjs';

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const REDIRECT_URI = `${ADMIN_ORIGIN}/admin/api/drive/callback`;
const LOGIN_KEY = 'drive:login';
const FOLDER_KEY = 'drive:folder';
export const FOLDER_NAME = 'kashishkapoor.com videos';
const RECONNECT = { drive: 'reconnect' };
/** A Drive file id, as Drive gives them. */
export const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
/** Each piece of an upload: a multiple of 256 KiB, as Drive asks, and well under the 100 MB a request may carry. */
export const CHUNK = 8 * 1024 * 1024;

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
  if (!String(tok.scope || SCOPE).includes('auth/drive.file')) throw new HttpError(400, 'Drive access was not ticked on Google’s screen. Connect again and allow it.');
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
  return { setup: true, connected: !login.broken, broken: !!login.broken, name: login.email || login.name, folder: folder?.id ? folderLink(folder.id) : '' };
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
  if (r.status === 404) throw new HttpError(410, 'The video file is gone from Google Drive (deleted, or moved out of reach). Upload it again.');
  if (reason === 'storageQuotaExceeded') throw new HttpError(507, 'Your Google Drive is full. Free some space, then upload again.');
  if (r.status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') throw new HttpError(503, 'Google Drive is busy just now. Try again in a minute.');
  if (r.status >= 500) throw new HttpError(503, `Google Drive error ${r.status}: ${msg}`);
  throw new HttpError(502, `Google Drive error ${r.status}: ${msg}`);
}

/** The folder the videos go in; made on the first upload, and again if it was deleted. */
export async function ensureFolder(env, login) {
  const saved = await readFolder(env);
  if (saved?.id) {
    const r = await call(env, login, 'GET', `${API}/files/${encodeURIComponent(saved.id)}?fields=id,trashed`, { ok: [404] });
    const f = r.status === 404 ? null : await r.json().catch(() => null);
    if (f?.id && !f.trashed) return saved.id;
  }
  const made = await (await call(env, login, 'POST', `${API}/files?fields=id`, { body: { name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' } })).json().catch(() => ({}));
  if (!made?.id) throw new HttpError(502, 'Google Drive did not make the videos folder. Try again.');
  await env.ADMIN_KV.put(FOLDER_KEY, JSON.stringify({ id: made.id }));
  return made.id;
}

/** Starts an upload into the folder. Returns the upload's private address (it is the key to it). */
export async function startUpload(env, login, { name, type, size }) {
  const folder = await ensureFolder(env, login);
  const r = await call(env, login, 'POST', `${UPLOAD}?uploadType=resumable&fields=id,name,size,mimeType,parents`, {
    body: { name, mimeType: type, parents: [folder] },
    headers: { 'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(size) },
  });
  const where = r.headers.get('Location') || '';
  if (!where.startsWith(`${UPLOAD}?`)) throw new HttpError(502, 'Google Drive did not give a place to upload the video.');
  return { session: where, folder };
}

/**
 * Sends one piece of the file. Returns { next } while Drive wants more (the next byte it expects),
 * or { file: { id, name, size, mimeType, parents } } once the whole file is in.
 */
export async function sendChunk(env, login, session, { bytes, offset, total, type }) {
  if (!String(session).startsWith(`${UPLOAD}?`)) throw new HttpError(400, 'That upload is not one of ours.');
  const end = offset + bytes.byteLength - 1;
  const r = await call(env, login, 'PUT', session, {
    raw: bytes,
    headers: { 'Content-Type': type, 'Content-Range': `bytes ${offset}-${end}/${total}` },
    ok: [308],
  });
  if (r.status === 308) {
    const m = /bytes=0-(\d+)/.exec(r.headers.get('Range') || '');
    return { next: m ? Number(m[1]) + 1 : 0 };
  }
  const file = await r.json().catch(() => ({}));
  if (!file?.id) throw new HttpError(502, 'Google Drive took the video but gave no file id. Check the folder in Drive, then upload again.');
  return { file };
}

/** The file's details, to check an upload landed whole and where we put it. */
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
