// Google Drive as the video calendar's storage. The laptop worker uploads each cut to Drive
// (Drafts/) and tells the site its file id; the admin plays it from there, and the posting job
// reads the approved cut from Drive at post time. The site only reads: it never changes or
// deletes anything in Drive.
//
// Env (Cloudflare Pages → Settings): the same Google OAuth client as YouTube
//   YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET   with a second redirect address, .../admin/api/drive/callback
//   ADMIN_KV                                    holds the Drive login
//
// Scope: drive.readonly, because the files are put there by the laptop, not by this site.
// Connect it with the Google account the laptop's rclone remote uploads to.

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN } from './notes-core.mjs';

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/drive/v3';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const REDIRECT_URI = `${ADMIN_ORIGIN}/admin/api/drive/callback`;
const LOGIN_KEY = 'drive:login';
const RECONNECT = { drive: 'reconnect' };
/** A Drive file id, as Drive gives them. */
export const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;

export const isSetUp = (env) => !!(env.YOUTUBE_CLIENT_ID && env.YOUTUBE_CLIENT_SECRET && env.ADMIN_KV);
function needSetup(env) {
  if (!env.YOUTUBE_CLIENT_ID || !env.YOUTUBE_CLIENT_SECRET) throw new HttpError(503, 'Google Drive is not set up yet: add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET (your Google OAuth client) in Cloudflare.');
  if (!env.ADMIN_KV) throw new HttpError(503, 'Google Drive needs the ADMIN_KV storage binding in Cloudflare.');
}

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

export async function loginStatus(env) {
  if (!isSetUp(env)) return { setup: false, connected: false };
  const login = await readLogin(env);
  if (!login?.refresh) return { setup: true, connected: false };
  return { setup: true, connected: !login.broken, broken: !!login.broken, name: login.email || login.name };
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
  if (r.status === 404) throw new HttpError(410, 'The video file is gone from Google Drive (deleted or moved to the trash). Ask for a new cut with Not yet, then approve it.');
    if (r.status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') throw new HttpError(503, 'Google Drive is busy just now. Try again in a minute.');
  if (r.status >= 500) throw new HttpError(503, `Google Drive error ${r.status}: ${msg}`);
  throw new HttpError(502, `Google Drive error ${r.status}: ${msg}`);
}

/** The file's details. */
export async function fileInfo(env, login, id) {
  if (!DRIVE_ID.test(String(id || ''))) throw new HttpError(400, 'That is not a Drive file.');
  return (await call(env, login, 'GET', `${API}/files/${encodeURIComponent(id)}?fields=id,name,size,mimeType,trashed,parents`)).json();
}

const FOLDER = 'application/vnd.google-apps.folder';
/** Kinds of file the laptop treats as footage (worker.py VIDEO_EXTENSIONS). */
export const VIDEO_NAME = /\.(mp4|mov|m4v|mkv|webm|mts)$/i;
const quote = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/**
 * The videos in every folder with this name that the Drive login can see: its own (the laptop's
 * rclone remote reads Raw/ at the top of My Drive) and ones shared with it (he uploads to
 * "kashishkapoor.com videos/Raw", shared from another account). Newest first; null when there is
 * no such folder. A file still uploading is not listed yet.
 */
export async function listVideos(env, login, folder) {
  const find = async (q, fields, extra = '') => (await call(env, login, 'GET', `${API}/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(fields)}${extra}`)).json();
  const dirs = await find(`name = '${quote(folder)}' and mimeType = '${FOLDER}' and trashed = false`, 'files(id)', '&pageSize=10');
  const ids = (dirs?.files || []).map((f) => f.id).filter((id) => DRIVE_ID.test(String(id || '')));
  if (!ids.length) return null;
  const files = [];
  for (const id of ids) {
    const got = await find(`'${id}' in parents and trashed = false and mimeType != '${FOLDER}'`, 'files(id,name,size,mimeType,createdTime)', '&orderBy=createdTime%20desc&pageSize=100');
    for (const f of got?.files || []) {
      if (!DRIVE_ID.test(String(f.id || '')) || !(VIDEO_NAME.test(f.name || '') || String(f.mimeType || '').startsWith('video/'))) continue;
      files.push({ id: f.id, name: String(f.name || ''), size: Number(f.size) || 0, at: Date.parse(f.createdTime) || 0 });
    }
  }
  return files.sort((a, b) => b.at - a.at);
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
