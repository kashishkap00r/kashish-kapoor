// X (Twitter) cross-posting for the admin: connect once, then post a note,
// as one long post (X Premium since 28 Dec 2026: up to 25,000 characters) or a thread,
// from the "Published" screen.
//
// Env (Cloudflare Pages → Settings):
//   X_CLIENT_ID, X_CLIENT_SECRET   from the X developer console (OAuth 2.0, Web App)
//   ADMIN_KV                       the same KV binding LinkedIn uses: holds the X login
//                                  and how far each note's thread got
//
// X bills each API call (pay-per-use). The suggested posts carry no links (X shows
// them to fewer people, and a post with a link costs more), but a link Kashish
// types in himself goes up as written.
//
// Unlike LinkedIn, X hands out a refresh token, so the login renews itself.

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN } from './notes-core.mjs';

const AUTHORIZE = 'https://x.com/i/oauth2/authorize';
const API = 'https://api.x.com';
const SCOPES = 'tweet.read tweet.write users.read media.write offline.access';
export const REDIRECT_URI = `${ADMIN_ORIGIN}/admin/api/x/callback`;
const LOGIN_KEY = 'x:login';
export const progressKey = (slug) => `x:posted:${slug}`;
export const MAX_X_MEDIA = 20; // X takes 20 pictures a post since 12 Nov 2026 (it was 4)
export const MAX_X_PICTURES = MAX_X_MEDIA; // a note's pictures, all on its first post

export const isSetUp = (env) => !!(env.X_CLIENT_ID && env.X_CLIENT_SECRET && env.ADMIN_KV);
function needSetup(env) {
  if (!env.X_CLIENT_ID || !env.X_CLIENT_SECRET) throw new HttpError(503, 'X is not set up yet: add X_CLIENT_ID and X_CLIENT_SECRET in Cloudflare.');
  if (!env.ADMIN_KV) throw new HttpError(503, 'X needs the ADMIN_KV storage binding in Cloudflare.');
}

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const basicAuth = (env) => `Basic ${btoa(`${env.X_CLIENT_ID}:${env.X_CLIENT_SECRET}`)}`;

/* ─── Connect (OAuth 2.0 with PKCE) ─── */

export async function connectUrl(env) {
  needSetup(env);
  const state = crypto.randomUUID();
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  await env.ADMIN_KV.put(`x:state:${state}`, verifier, { expirationTtl: 600 });
  const q = new URLSearchParams({
    response_type: 'code', client_id: env.X_CLIENT_ID, redirect_uri: REDIRECT_URI, scope: SCOPES,
    state, code_challenge: challenge, code_challenge_method: 'S256',
  });
  return `${AUTHORIZE}?${q}`;
}

async function tokenCall(env, form) {
  const r = await fetch(`${API}/2/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basicAuth(env) },
    body: new URLSearchParams(form),
  });
  const tok = await r.json().catch(() => ({}));
  return { ok: r.ok && !!tok.access_token, tok, status: r.status };
}

export async function finishConnect(env, params) {
  needSetup(env);
  if (params.get('error')) throw new HttpError(400, `X said no: ${params.get('error_description') || params.get('error')}`);
  const state = params.get('state') || '';
  const code = params.get('code') || '';
  const verifier = state && (await env.ADMIN_KV.get(`x:state:${state}`));
  if (!code || !verifier) throw new HttpError(400, 'This X sign-in is old or was not started from your admin. Press Connect again.');
  await env.ADMIN_KV.delete(`x:state:${state}`);

  const { ok, tok, status } = await tokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier, client_id: env.X_CLIENT_ID });
  if (!ok) throw new HttpError(502, `X refused the sign-in: ${tok.error_description || tok.error || status}`);
  const login = { token: tok.access_token, refresh: tok.refresh_token || '', expiresAt: Date.now() + (Number(tok.expires_in) || 7200) * 1000 };
  const me = await (await call(env, login, 'GET', '/2/users/me')).json().catch(() => ({}));
  if (!me?.data?.id) throw new HttpError(502, 'X signed you in but would not say who you are.');
  Object.assign(login, { id: me.data.id, username: me.data.username || '', name: me.data.name || '' });
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(login));
  return { name: login.name, username: login.username };
}

async function readLogin(env) {
  try { return JSON.parse((await env.ADMIN_KV.get(LOGIN_KEY)) || 'null'); } catch { return null; }
}

export async function loginStatus(env) {
  if (!isSetUp(env)) return { setup: false, connected: false };
  const login = await readLogin(env);
  if (!login?.token) return { setup: true, connected: false };
  // A login with a refresh token renews itself, so it counts as connected.
  return { setup: true, connected: !!login.refresh || login.expiresAt > Date.now() + 60_000, name: login.name, username: login.username };
}

const RECONNECT = { x: 'reconnect' };
/** The current login, renewed first if its 2-hour token ran out (X rotates the refresh token too). */
export async function requireLogin(env) {
  needSetup(env);
  const login = await readLogin(env);
  if (!login?.token) throw new HttpError(409, 'Connect X first.', RECONNECT);
  if (login.expiresAt > Date.now() + 60_000) return login;
  if (!login.refresh) throw new HttpError(409, 'Your X login ran out. Press Reconnect X, then post again.', RECONNECT);
  const { ok, tok } = await tokenCall(env, { grant_type: 'refresh_token', refresh_token: login.refresh, client_id: env.X_CLIENT_ID });
  if (!ok) throw new HttpError(409, 'X no longer accepts the login. Press Reconnect X, then post again.', RECONNECT);
  const fresh = { ...login, token: tok.access_token, refresh: tok.refresh_token || login.refresh, expiresAt: Date.now() + (Number(tok.expires_in) || 7200) * 1000 };
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(fresh));
  return fresh;
}

/* ─── Posting ─── */

async function call(env, login, method, path, body, form) {
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${login.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: form || (body ? JSON.stringify(body) : undefined),
  });
  if (r.ok) return r;
  const j = await r.json().catch(() => ({}));
  const msg = j.detail || j.title || j.errors?.[0]?.message || r.statusText;
  const e = xError(r.status, msg, body?.text);
  e.xStatus = r.status; // X's own answer, so a caller can tell "X refused this post" (400/403) from the rest
  throw e;
}
/** X turned down a post for its length: the account has no subscription that allows long posts. */
export const LONG_REFUSED = 'X would not take a post this long. Long posts need X Premium on the account you connected: check it is active there, or switch to a shorter post.';
const looksTooLong = (msg) => /too long|longer than|more than 280|280 char|exceeds?.{0,20}(length|characters)|character limit/i.test(String(msg || ''));
function xError(status, msg, text = '') {
  // A long post refused (any wording X uses) gets a plain reason, so he knows it's the subscription, not the words.
  if ([400, 403].includes(status) && [...String(text || '')].length > 280 && looksTooLong(msg)) {
    const e = new HttpError(400, `${LONG_REFUSED} (X said: ${msg})`);
    e.tooLong = true;
    return e;
  }
  if (status === 401) return new HttpError(409, 'X no longer accepts the login. Press Reconnect X, then post again.', RECONNECT);
  if (status === 402) return new HttpError(402, 'Your X API credits ran out. Add credits in the X developer console, then post again.');
  if (status === 429) return new HttpError(503, 'X says too many posts for now. Try again in 15 minutes.');
  if (status === 403) return new HttpError(502, `X refused: ${msg}. (Is the app set to "Read and write"? Is this text already posted?${[...String(text || '')].length > 280 ? ' Over 280 characters also needs X Premium active on the connected account.' : ''})`);
  return new HttpError(502, `X error ${status}: ${msg}`);
}

/** Upload one JPEG; X returns a media id to attach to a post. */
async function uploadImage(env, login, bytes) {
  const form = new FormData();
  form.append('media', new Blob([bytes], { type: 'image/jpeg' }), 'picture.jpg');
  form.append('media_category', 'tweet_image');
  form.append('media_type', 'image/jpeg');
  const j = await (await call(env, login, 'POST', '/2/media/upload', null, form)).json().catch(() => ({}));
  const id = j?.data?.id || j?.media_id_string;
  if (!id) throw new HttpError(502, 'X took the picture but gave no id for it.');
  return String(id);
}

/**
 * Post parts as a thread (one part = one post), pictures on the first.
 * progress: ids already posted for this note (a retry carries on from there);
 * save(ids) records each step. Returns all post ids.
 */
export async function postThread(env, login, { parts, pictures = [] }, { progress = [], save = async () => {} } = {}) {
  const ids = [...progress];
  for (let i = ids.length; i < parts.length; i++) {
    const body = { text: parts[i] };
    if (i === 0 && pictures.length) {
      const media = [];
      for (const p of pictures.slice(0, MAX_X_PICTURES)) media.push(await uploadImage(env, login, p.bytes));
      body.media = { media_ids: media };
    }
    if (i > 0) body.reply = { in_reply_to_tweet_id: ids[i - 1] };
    const j = await (await call(env, login, 'POST', '/2/tweets', body)).json().catch(() => ({}));
    if (!j?.data?.id) throw new HttpError(502, 'X took the post but did not say where it is. Check your profile before posting again.');
    ids.push(String(j.data.id));
    await save(ids);
  }
  return ids;
}

/** Uploads JPEGs (ArrayBuffers) and returns their media ids, in order. */
export async function uploadImages(env, login, list) {
  const ids = [];
  for (const bytes of list) ids.push(await uploadImage(env, login, bytes));
  return ids;
}

/**
 * A thread where each post carries already-uploaded pictures: parts = [{ text, mediaIds }].
 * progress: post ids already out (a retry carries on from there, so nothing goes out twice).
 * On a failure midway the error carries .posted (the ids that did go out). Returns all post ids.
 */
export async function postPictureThread(env, login, parts, { progress = [] } = {}) {
  const ids = [...progress];
  try {
    for (let i = ids.length; i < parts.length; i++) {
      const body = { text: parts[i].text };
      if (parts[i].mediaIds?.length) body.media = { media_ids: parts[i].mediaIds.slice(0, MAX_X_MEDIA) };
      if (i > 0) body.reply = { in_reply_to_tweet_id: ids[i - 1] };
      const j = await (await call(env, login, 'POST', '/2/tweets', body)).json().catch(() => ({}));
      if (!j?.data?.id) throw new HttpError(502, 'X took the post but did not say where it is. Check your profile before posting again.');
      ids.push(String(j.data.id));
    }
  } catch (e) {
    e.posted = ids;
    throw e;
  }
  return ids;
}

export const postUrl = (login, id) => `https://x.com/${login.username || 'i/web'}/status/${id}`;

/* ─── Video (for the video calendar) ─── */
const X_CHUNK = 4 * 1024 * 1024;

/** Uploads a video in 4 MB parts. read(offset, length) gives an ArrayBuffer. Returns the media id. */
export async function uploadVideo(env, login, { size, type, read }) {
  const init = await (await call(env, login, 'POST', '/2/media/upload/initialize', { media_type: type, total_bytes: size, media_category: 'amplify_video' })).json().catch(() => ({}));
  const id = init?.data?.id;
  if (!id) throw new HttpError(502, 'X did not give a place to upload the video.');
  for (let i = 0, off = 0; off < size; i++, off += X_CHUNK) {
    const len = Math.min(X_CHUNK, size - off);
    const form = new FormData();
    form.append('media', new Blob([await read(off, len)], { type: 'application/octet-stream' }), 'part');
    form.append('segment_index', String(i));
    await call(env, login, 'POST', `/2/media/upload/${encodeURIComponent(id)}/append`, null, form);
  }
  await call(env, login, 'POST', `/2/media/upload/${encodeURIComponent(id)}/finalize`);
  return String(id);
}

/** 'ready' | 'busy', or throws with X's reason. */
export async function videoState(env, login, id) {
  const j = await (await call(env, login, 'GET', `/2/media/upload?command=STATUS&media_id=${encodeURIComponent(id)}`)).json().catch(() => ({}));
  const p = j?.data?.processing_info;
  if (!p || p.state === 'succeeded') return 'ready';
  if (p.state === 'failed') throw new HttpError(502, `X could not process the video: ${p.error?.message || p.error?.name || 'no reason given'}.`);
  return 'busy';
}

/** Posts the video with its text. Returns the post's address. */
export async function postVideo(env, login, { text, mediaId }) {
  const j = await (await call(env, login, 'POST', '/2/tweets', { text, media: { media_ids: [mediaId] } })).json().catch(() => ({}));
  if (!j?.data?.id) throw new HttpError(502, 'X took the post but did not say where it is. Check your profile before retrying.');
  return postUrl(login, String(j.data.id));
}
