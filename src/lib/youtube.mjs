// YouTube Shorts for the video calendar: connect once, then each scheduled video is uploaded
// as private with a publish time, and YouTube makes it public at the slot.
//
// Env (Cloudflare Pages → Settings):
//   YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET   a Google Cloud OAuth client (Web application)
//   ADMIN_KV                                    holds the login (with its refresh token)
//
// Things Google decides, not this code (docs/notes-admin.md has the steps):
// - Uploads from unaudited API projects are no longer kept private (Google's "Quota and
//   compliance audits" page and the videos resource, checked 13 Dec 2026), so publishAt works
//   within the default quota. publishAt needs privacyStatus "private" sent with it.
// - While the OAuth app is in "Testing", Google ends the login after 7 days.

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN } from './notes-core.mjs';

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
const SCOPES = 'https://www.googleapis.com/auth/youtube';
export const REDIRECT_URI = `${ADMIN_ORIGIN}/admin/api/youtube/callback`;
const LOGIN_KEY = 'youtube:login';
const RECONNECT = { youtube: 'reconnect' };
/** A publish time this close (or past) makes no sense to YouTube: the video goes public at once. */
const NEAR_MS = 15 * 60 * 1000;

export const isSetUp = (env) => !!(env.YOUTUBE_CLIENT_ID && env.YOUTUBE_CLIENT_SECRET && env.ADMIN_KV);
function needSetup(env) {
  if (!env.YOUTUBE_CLIENT_ID || !env.YOUTUBE_CLIENT_SECRET) throw new HttpError(503, 'YouTube is not set up yet: add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in Cloudflare.');
  if (!env.ADMIN_KV) throw new HttpError(503, 'YouTube needs the ADMIN_KV storage binding in Cloudflare.');
}

export async function connectUrl(env) {
  needSetup(env);
  const state = crypto.randomUUID();
  await env.ADMIN_KV.put(`youtube:state:${state}`, '1', { expirationTtl: 600 });
  const q = new URLSearchParams({
    client_id: env.YOUTUBE_CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPES,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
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
  if (!state || !code || !(await env.ADMIN_KV.get(`youtube:state:${state}`))) {
    throw new HttpError(400, 'This YouTube sign-in is old or was not started from your admin. Press Connect again.');
  }
  await env.ADMIN_KV.delete(`youtube:state:${state}`);
  const { ok, tok, status } = await tokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI });
  if (!ok) throw new HttpError(502, `Google refused the sign-in: ${tok.error_description || tok.error || status}`);
  if (!tok.refresh_token) throw new HttpError(502, 'Google did not give a lasting login. Remove the app from your Google account’s third-party access, then connect again.');
  if (!String(tok.scope || SCOPES).includes('auth/youtube')) throw new HttpError(400, 'YouTube access was not ticked on Google’s screen. Connect again and allow it.');
  const login = { token: tok.access_token, refresh: tok.refresh_token, expiresAt: Date.now() + (Number(tok.expires_in) || 3600) * 1000 };
  const r = await call(env, login, 'GET', `${API}/channels?part=snippet&mine=true`);
  const ch = (await r.json().catch(() => ({})))?.items?.[0];
  if (!ch?.id) throw new HttpError(400, 'That Google account has no YouTube channel. Connect with the account that owns your channel.');
  Object.assign(login, { channelId: ch.id, name: ch.snippet?.title || '', handle: ch.snippet?.customUrl || '' });
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(login));
  return { name: login.name, handle: login.handle };
}

async function readLogin(env) {
  try { return JSON.parse((await env.ADMIN_KV.get(LOGIN_KEY)) || 'null'); } catch { return null; }
}

export async function loginStatus(env) {
  if (!isSetUp(env)) return { setup: false, connected: false };
  const login = await readLogin(env);
  if (!login?.refresh) return { setup: true, connected: false };
  return { setup: true, connected: !login.broken, broken: !!login.broken, name: login.handle || login.name };
}

/** The login with a fresh access token. */
export async function requireLogin(env) {
  needSetup(env);
  const login = await readLogin(env);
  if (!login?.refresh || login.broken) throw new HttpError(409, 'Connect YouTube first.', RECONNECT);
  if (login.expiresAt > Date.now() + 60_000) return login;
  const { ok, tok } = await tokenCall(env, { grant_type: 'refresh_token', refresh_token: login.refresh });
  if (!ok) {
    if (tok.error === 'invalid_grant') {
      await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify({ ...login, broken: true }));
      throw new HttpError(409, 'Google ended the YouTube login. Press Connect YouTube, then retry.', RECONNECT);
    }
    throw new HttpError(503, 'Google did not renew the YouTube login just now. It will try again.');
  }
  const fresh = { ...login, token: tok.access_token, expiresAt: Date.now() + (Number(tok.expires_in) || 3600) * 1000 };
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(fresh));
  return fresh;
}

async function call(env, login, method, url, { body, headers = {}, raw } = {}) {
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${login.token}`, ...(body ? { 'Content-Type': 'application/json; charset=UTF-8' } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
    ...(raw && typeof raw === 'object' && typeof FixedLengthStream === 'undefined' ? { duplex: 'half' } : {}),
  });
  if (r.ok) return r;
  const j = await r.json().catch(() => ({}));
  const reason = j?.error?.errors?.[0]?.reason || '';
  const msg = j?.error?.message || r.statusText;
  if (r.status === 401) throw new HttpError(409, 'YouTube no longer accepts the login. Press Connect YouTube, then retry.', RECONNECT);
  if (reason === 'quotaExceeded' || reason === 'rateLimitExceeded') throw new HttpError(503, 'YouTube’s daily upload allowance for this app is used up. It resets at midnight Pacific time.');
  if (reason === 'uploadLimitExceeded') throw new HttpError(503, 'YouTube says this channel has uploaded its limit for today.');
  if (reason === 'youtubeSignupRequired') throw new HttpError(400, 'That Google account has no YouTube channel.');
  throw new HttpError(502, `YouTube error ${r.status}: ${msg}`);
}

/**
 * Uploads the video. With a publish time more than 15 minutes ahead it goes up private and
 * YouTube makes it public then; otherwise it goes up public now.
 * body: a stream of the file (size bytes). Returns { id, url, publishAt }.
 */
export async function upload(env, login, { body, size, type, title, description, at }, now = Date.now()) {
  const later = at - now > NEAR_MS;
  const meta = {
    snippet: { title, description, categoryId: '27' },
    status: { privacyStatus: later ? 'private' : 'public', ...(later ? { publishAt: new Date(at).toISOString() } : {}), selfDeclaredMadeForKids: false },
  };
  const start = await call(env, login, 'POST', `${UPLOAD}?uploadType=resumable&part=snippet,status`, {
    body: meta, headers: { 'X-Upload-Content-Length': String(size), 'X-Upload-Content-Type': type },
  });
  const where = start.headers.get('Location');
  if (!where || !where.startsWith('https://www.googleapis.com/')) throw new HttpError(502, 'YouTube did not give a place to upload the video.');
  const done = await call(env, login, 'PUT', where, { raw: body, headers: { 'Content-Type': type, 'Content-Length': String(size) } });
  const v = await done.json().catch(() => ({}));
  if (!v?.id) throw new HttpError(502, 'YouTube took the video but gave no id. Check YouTube Studio before retrying.');
  return { id: v.id, url: `https://www.youtube.com/shorts/${v.id}`, publishAt: later ? at : 0 };
}

/** Takes a scheduled upload back: it stays on the channel as a private video, with no publish time. */
export async function unschedule(env, login, id) {
  await call(env, login, 'PUT', `${API}/videos?part=status`, { body: { id, status: { privacyStatus: 'private', selfDeclaredMadeForKids: false } } });
}

/** Moves a scheduled upload's publish time (it stays private until then). */
export async function reschedule(env, login, id, at) {
  await call(env, login, 'PUT', `${API}/videos?part=status`, { body: { id, status: { privacyStatus: 'private', publishAt: new Date(at).toISOString(), selfDeclaredMadeForKids: false } } });
}

/** Is it public yet? 'public' | 'private' | 'gone' */
export async function privacy(env, login, id) {
  const r = await call(env, login, 'GET', `${API}/videos?part=status&id=${encodeURIComponent(id)}`);
  const v = (await r.json().catch(() => ({})))?.items?.[0];
  return v ? v.status?.privacyStatus || 'private' : 'gone';
}
