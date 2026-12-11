// Instagram Reels for the video calendar (Instagram API with Instagram Login, the official one).
// Instagram has no scheduling in its API, so the posting job sends the Reel shortly before its
// slot and publishes it at the slot. Instagram fetches the video itself from a signed link
// to this site that works for a few hours (see /api/video-file).
//
// Env (Cloudflare Pages → Settings):
//   INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET   from the Meta app's "Instagram API with Instagram login"
//   INSTAGRAM_VERSION                        optional Graph API version, default v23.0
//   ADMIN_KV                                 holds the login (60 days, renewed when it is used)
// The account must be an Instagram professional account (creator or business).

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN } from './notes-core.mjs';

const AUTHORIZE = 'https://www.instagram.com/oauth/authorize';
const SHORT_TOKEN = 'https://api.instagram.com/oauth/access_token';
const GRAPH = 'https://graph.instagram.com';
const SCOPES = 'instagram_business_basic,instagram_business_content_publish';
export const REDIRECT_URI = `${ADMIN_ORIGIN}/admin/api/instagram/callback`;
const LOGIN_KEY = 'instagram:login';
const RECONNECT = { instagram: 'reconnect' };
const DAY = 86400000;

const version = (env) => (/^v\d+\.\d+$/.test(env.INSTAGRAM_VERSION || '') ? env.INSTAGRAM_VERSION : 'v23.0');
export const isSetUp = (env) => !!(env.INSTAGRAM_APP_ID && env.INSTAGRAM_APP_SECRET && env.ADMIN_KV);
function needSetup(env) {
  if (!env.INSTAGRAM_APP_ID || !env.INSTAGRAM_APP_SECRET) throw new HttpError(503, 'Instagram is not set up yet: add INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET in Cloudflare.');
  if (!env.ADMIN_KV) throw new HttpError(503, 'Instagram needs the ADMIN_KV storage binding in Cloudflare.');
}

export async function connectUrl(env) {
  needSetup(env);
  const state = crypto.randomUUID();
  await env.ADMIN_KV.put(`instagram:state:${state}`, '1', { expirationTtl: 600 });
  const q = new URLSearchParams({ client_id: env.INSTAGRAM_APP_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPES, state });
  return `${AUTHORIZE}?${q}`;
}

export async function finishConnect(env, params) {
  needSetup(env);
  if (params.get('error')) throw new HttpError(400, `Instagram said no: ${params.get('error_description') || params.get('error_reason') || params.get('error')}`);
  const state = params.get('state') || '';
  const code = (params.get('code') || '').replace(/#_$/, '');
  if (!state || !code || !(await env.ADMIN_KV.get(`instagram:state:${state}`))) {
    throw new HttpError(400, 'This Instagram sign-in is old or was not started from your admin. Press Connect again.');
  }
  await env.ADMIN_KV.delete(`instagram:state:${state}`);
  const sr = await fetch(SHORT_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.INSTAGRAM_APP_ID, client_secret: env.INSTAGRAM_APP_SECRET, grant_type: 'authorization_code', redirect_uri: REDIRECT_URI, code }),
  });
  const short = await sr.json().catch(() => ({}));
  const shortToken = short.access_token || short.data?.[0]?.access_token;
  if (!sr.ok || !shortToken) throw new HttpError(502, `Instagram refused the sign-in: ${short.error_message || short.error?.message || sr.status}`);
  const lr = await fetch(`${GRAPH}/access_token?${new URLSearchParams({ grant_type: 'ig_exchange_token', client_secret: env.INSTAGRAM_APP_SECRET, access_token: shortToken })}`);
  const long = await lr.json().catch(() => ({}));
  if (!lr.ok || !long.access_token) throw new HttpError(502, 'Instagram signed you in but would not give a lasting login.');
  const login = { token: long.access_token, expiresAt: Date.now() + (Number(long.expires_in) || 60 * 86400) * 1000, renewedAt: Date.now() };
  const me = await (await call(env, login, 'GET', `/me?fields=user_id,username,account_type`)).json().catch(() => ({}));
  const id = String(me.user_id || me.id || '');
  if (!id) throw new HttpError(502, 'Instagram signed you in but would not say who you are.');
  if (me.account_type && !/BUSINESS|CREATOR|MEDIA_CREATOR/i.test(me.account_type)) {
    throw new HttpError(400, 'This is a personal Instagram account. Switch it to a professional (creator) account in the Instagram app, then connect again.');
  }
  Object.assign(login, { id, username: me.username || '' });
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(login));
  return { username: login.username, expiresAt: login.expiresAt };
}

async function readLogin(env) {
  try { return JSON.parse((await env.ADMIN_KV.get(LOGIN_KEY)) || 'null'); } catch { return null; }
}

export async function loginStatus(env) {
  if (!isSetUp(env)) return { setup: false, connected: false };
  const login = await readLogin(env);
  if (!login?.token) return { setup: true, connected: false };
  return { setup: true, connected: login.expiresAt > Date.now() + 60_000, name: login.username ? `@${login.username}` : '', expiresAt: login.expiresAt };
}

/** The login, renewed for another 60 days when it is over a day old and has under 30 days left. */
export async function requireLogin(env) {
  needSetup(env);
  const login = await readLogin(env);
  if (!login?.token) throw new HttpError(409, 'Connect Instagram first.', RECONNECT);
  if (login.expiresAt <= Date.now() + 60_000) throw new HttpError(409, 'Your Instagram login ran out. Press Connect Instagram, then retry.', RECONNECT);
  if (login.expiresAt - Date.now() < 30 * DAY && Date.now() - (login.renewedAt || 0) > DAY) {
    const r = await fetch(`${GRAPH}/refresh_access_token?${new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: login.token })}`);
    const t = await r.json().catch(() => ({}));
    if (r.ok && t.access_token) {
      const fresh = { ...login, token: t.access_token, expiresAt: Date.now() + (Number(t.expires_in) || 60 * 86400) * 1000, renewedAt: Date.now() };
      await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(fresh));
      return fresh;
    }
  }
  return login;
}

async function call(env, login, method, path, body) {
  const r = await fetch(`${GRAPH}/${version(env)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${login.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.ok) return r;
  const e = (await r.json().catch(() => ({})))?.error || {};
  if (r.status === 401 || e.code === 190) throw new HttpError(409, 'Instagram no longer accepts the login. Press Connect Instagram, then retry.', RECONNECT);
  if (e.code === 4 || e.code === 17 || e.code === 32 || e.code === 613 || r.status === 429) throw new HttpError(503, 'Instagram says too many requests for now. It will try again.');
  if (e.code === 9 && e.error_subcode === 2207042) throw new HttpError(503, 'Instagram says this account has posted its limit for today.');
  throw new HttpError(502, `Instagram error ${r.status}: ${e.error_user_msg || e.message || r.statusText}`);
}

/** Step 1: Instagram starts fetching the video. Returns the container id. */
export async function startReel(env, login, { videoUrl, caption }) {
  const j = await (await call(env, login, 'POST', `/${login.id}/media`, { media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: true })).json().catch(() => ({}));
  if (!j?.id) throw new HttpError(502, 'Instagram did not take the Reel.');
  return String(j.id);
}

/** Step 2: is the Reel ready? 'ready' | 'busy', or throws with Instagram's reason. */
export async function reelState(env, login, container) {
  const j = await (await call(env, login, 'GET', `/${container}?fields=status_code,status`)).json().catch(() => ({}));
  if (j.status_code === 'FINISHED') return 'ready';
  if (j.status_code === 'PUBLISHED') return 'ready';
  if (j.status_code === 'ERROR') throw new HttpError(502, `Instagram could not process the video: ${j.status || 'no reason given'}. Reels need MP4 or MOV, 3 seconds to 15 minutes, under 300 MB.`);
  if (j.status_code === 'EXPIRED') throw new HttpError(502, 'Instagram’s copy of the video expired before the slot. Retry to send it again.');
  return 'busy';
}

/** Step 3: publish. Returns the Reel's address. */
export async function publishReel(env, login, container) {
  const j = await (await call(env, login, 'POST', `/${login.id}/media_publish`, { creation_id: container })).json().catch(() => ({}));
  if (!j?.id) throw new HttpError(502, 'Instagram took the Reel but did not say where it is. Check your profile before retrying.');
  const p = await call(env, login, 'GET', `/${j.id}?fields=permalink`).then((r) => r.json()).catch(() => ({}));
  return /^https:\/\/www\.instagram\.com\//.test(p?.permalink || '') ? p.permalink : `https://www.instagram.com/${login.username || ''}`;
}
