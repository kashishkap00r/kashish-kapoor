// Threads cross-posting for the admin: connect once, then post a note, as one
// post or a chain of replies, from the "Published" screen. Uses Meta's official
// Threads API (no scraping, no unofficial tools).
//
// Env (Cloudflare Pages → Settings):
//   THREADS_APP_ID, THREADS_APP_SECRET   the Threads app ID and secret from the Meta
//                                        developer app (Use cases → Threads API → Settings),
//                                        not the main Meta app ID
//   ADMIN_KV                             the same KV binding X and LinkedIn use: holds the
//                                        Threads login and how far each note's chain got
//
// The login is a long-lived token (60 days). It renews itself whenever it is more
// than a day old and has under a week left, so posting every few weeks keeps it alive.
// Posts are text only for now: Threads fetches pictures from a public JPEG or PNG
// address, and the site's pictures are WebP.

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN, THREADS_LIMIT, threadsLength } from './notes-core.mjs';

export { THREADS_LIMIT, threadsLength };

const AUTHORIZE = 'https://threads.com/oauth/authorize';
const GRAPH = 'https://graph.threads.com';
const GRAPH_NET = 'https://graph.threads.net'; // long-lived token exchange and refresh live here
const SCOPES = 'threads_basic,threads_content_publish,threads_manage_replies';
export const REDIRECT_URI = `${ADMIN_ORIGIN}/admin/api/threads/callback`;
const LOGIN_KEY = 'threads:login';
export const progressKey = (slug) => `threads:posted:${slug}`;
const DAY = 86400000;

export const isSetUp = (env) => !!(env.THREADS_APP_ID && env.THREADS_APP_SECRET && env.ADMIN_KV);
function needSetup(env) {
  if (!env.THREADS_APP_ID || !env.THREADS_APP_SECRET) throw new HttpError(503, 'Threads is not set up yet: add THREADS_APP_ID and THREADS_APP_SECRET in Cloudflare.');
  if (!env.ADMIN_KV) throw new HttpError(503, 'Threads needs the ADMIN_KV storage binding in Cloudflare.');
}

const RECONNECT = { threads: 'reconnect' };

async function getJson(url, init) {
  const r = await fetch(url, init);
  const j = await r.json().catch(() => ({}));
  return { r, j };
}
const errMsg = (j, r) => j?.error?.error_user_msg || j?.error?.message || j?.error_message || r.statusText || String(r.status);

/* ─── Connect (OAuth 2.0 authorization code) ─── */

export async function connectUrl(env) {
  needSetup(env);
  const state = crypto.randomUUID();
  await env.ADMIN_KV.put(`threads:state:${state}`, '1', { expirationTtl: 600 });
  const q = new URLSearchParams({ client_id: env.THREADS_APP_ID, redirect_uri: REDIRECT_URI, scope: SCOPES, response_type: 'code', state });
  return `${AUTHORIZE}?${q}`;
}

export async function finishConnect(env, params) {
  needSetup(env);
  if (params.get('error')) throw new HttpError(400, `Threads said no: ${params.get('error_description') || params.get('error_reason') || params.get('error')}`);
  const state = params.get('state') || '';
  // Threads adds #_ to the address it sends back; a browser drops it, but strip it in case.
  const code = (params.get('code') || '').replace(/#_$/, '');
  const known = state && (await env.ADMIN_KV.get(`threads:state:${state}`));
  if (!code || !known) throw new HttpError(400, 'This Threads sign-in is old or was not started from your admin. Press Connect again.');
  await env.ADMIN_KV.delete(`threads:state:${state}`);

  const short = await getJson(`${GRAPH}/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.THREADS_APP_ID, client_secret: env.THREADS_APP_SECRET, code, grant_type: 'authorization_code', redirect_uri: REDIRECT_URI }),
  });
  if (!short.r.ok || !short.j.access_token) throw new HttpError(502, `Threads refused the sign-in: ${errMsg(short.j, short.r)}`);

  const long = await getJson(`${GRAPH_NET}/access_token?${new URLSearchParams({ grant_type: 'th_exchange_token', client_secret: env.THREADS_APP_SECRET, access_token: short.j.access_token })}`);
  if (!long.r.ok || !long.j.access_token) throw new HttpError(502, `Threads gave a short login but not a 60-day one: ${errMsg(long.j, long.r)}`);
  const now = Date.now();
  const login = { token: long.j.access_token, expiresAt: now + (Number(long.j.expires_in) || 60 * 86400) * 1000, renewedAt: now };

  // The id in the token answer is a JSON number too big for JavaScript; ask for it as text.
  const me = await getJson(`${GRAPH}/v1.0/me?${new URLSearchParams({ fields: 'id,username,name', access_token: login.token })}`);
  if (!me.r.ok || !me.j.id) throw new HttpError(502, 'Threads signed you in but would not say who you are.');
  Object.assign(login, { id: String(me.j.id), username: me.j.username || '', name: me.j.name || '' });
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(login));
  return { name: login.name, username: login.username, expiresAt: login.expiresAt };
}

async function readLogin(env) {
  try { return JSON.parse((await env.ADMIN_KV.get(LOGIN_KEY)) || 'null'); } catch { return null; }
}

export async function loginStatus(env) {
  if (!isSetUp(env)) return { setup: false, connected: false };
  const login = await readLogin(env);
  if (!login?.token) return { setup: true, connected: false };
  return { setup: true, connected: login.expiresAt > Date.now() + 60_000, name: login.name, username: login.username, expiresAt: login.expiresAt };
}

/** The current login, renewed first when it is over a day old and has under a week left. */
export async function requireLogin(env) {
  needSetup(env);
  const login = await readLogin(env);
  if (!login?.token) throw new HttpError(409, 'Connect Threads first.', RECONNECT);
  const now = Date.now();
  if (login.expiresAt <= now + 60_000) throw new HttpError(409, 'Your Threads login ran out. Press Reconnect Threads, then post again.', RECONNECT);
  if (login.expiresAt - now < 7 * DAY && now - (login.renewedAt || 0) > DAY) {
    const { r, j } = await getJson(`${GRAPH_NET}/refresh_access_token?${new URLSearchParams({ grant_type: 'th_refresh_token', access_token: login.token })}`);
    if (r.ok && j.access_token) {
      const fresh = { ...login, token: j.access_token, expiresAt: now + (Number(j.expires_in) || 60 * 86400) * 1000, renewedAt: now };
      await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(fresh));
      return fresh;
    }
    // A failed renewal leaves the old login, which still works until it runs out.
  }
  return login;
}

/* ─── Posting ─── */

async function call(login, method, path, params = {}) {
  const q = new URLSearchParams({ ...params, access_token: login.token });
  const { r, j } = method === 'GET'
    ? await getJson(`${GRAPH}/v1.0${path}?${q}`)
    : await getJson(`${GRAPH}/v1.0${path}`, { method, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: q });
  if (r.ok) return j;
  const code = j?.error?.code;
  if (r.status === 401 || code === 190) throw new HttpError(409, 'Threads no longer accepts the login. Press Reconnect Threads, then post again.', RECONNECT);
  if (r.status === 429 || code === 4 || code === 17 || code === 32 || code === 613) throw new HttpError(503, 'Threads says too many posts for now. Try again later.');
  throw new HttpError(502, `Threads error ${r.status}: ${errMsg(j, r)}`);
}

const pause = (ms) => new Promise((res) => setTimeout(res, ms));

/** Wait until Threads has finished preparing a post (text is usually ready at once). */
async function waitReady(login, containerId, { tries = 6, wait = 2000 } = {}) {
  for (let i = 0; i < tries; i++) {
    const j = await call(login, 'GET', `/${containerId}`, { fields: 'status,error_message' });
    if (!j.status || j.status === 'FINISHED' || j.status === 'PUBLISHED') return;
    if (j.status === 'ERROR' || j.status === 'EXPIRED') throw new HttpError(502, `Threads could not prepare the post: ${j.error_message || j.status}`);
    await pause(wait);
  }
  throw new HttpError(504, 'Threads is still preparing the post. Try again in a minute; nothing went up yet.');
}

/**
 * Post parts as a chain (one part = one post, each a reply to the one before).
 * progress: post ids already up for this note (a retry carries on from there);
 * save(ids) records each step. Returns all post ids.
 */
export async function postChain(env, login, { parts }, { progress = [], save = async () => {}, wait } = {}) {
  const ids = [...progress];
  for (let i = ids.length; i < parts.length; i++) {
    const params = { media_type: 'TEXT', text: parts[i] };
    if (i > 0) params.reply_to_id = ids[i - 1];
    const made = await call(login, 'POST', `/${login.id}/threads`, params);
    if (!made.id) throw new HttpError(502, 'Threads took the post but gave no id for it.');
    await waitReady(login, made.id, wait);
    const pub = await call(login, 'POST', `/${login.id}/threads_publish`, { creation_id: made.id });
    if (!pub.id) throw new HttpError(502, 'Threads published the post but did not say where it is. Check your profile before posting again.');
    ids.push(String(pub.id));
    await save(ids);
  }
  return ids;
}

/** The first post's own link, or the profile if Threads won't say. */
export async function postUrl(login, id) {
  try {
    const j = await call(login, 'GET', `/${id}`, { fields: 'permalink' });
    if (/^https:\/\/(www\.)?threads\.(com|net)\//.test(j.permalink || '')) return j.permalink;
  } catch { /* fall through */ }
  return `https://www.threads.com/@${login.username || ''}`;
}
