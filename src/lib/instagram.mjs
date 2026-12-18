// Instagram Reels for the video calendar, through Meta's "Instagram API with Unified login".
// Meta apps made since late 2026 no longer get the separate Instagram login: they sign in with
// Facebook Login for Business and a configuration (config_id) that hands back a system-user
// token which never runs out, and post through graph.facebook.com.
// Instagram has no scheduling in its API, so the posting job sends the Reel shortly before its
// slot and publishes it at the slot. Instagram fetches the video itself from a signed link
// to this site that works for a few hours (see /api/video-file).
//
// Env (Cloudflare Pages → Settings):
//   INSTAGRAM_APP_ID       the Meta app's App ID (App settings → Basic)
//   INSTAGRAM_APP_SECRET   the Meta app's App secret (App settings → Basic)
//   INSTAGRAM_CONFIG_ID    the Configuration ID under Instagram API → API setup with Unified login
//   INSTAGRAM_ACCOUNT_ID   optional: the Instagram account's id, if Meta doesn't say which one was picked
//   INSTAGRAM_VERSION      optional Graph API version, default v23.0
//   ADMIN_KV               holds the login
// The account must be an Instagram professional account (creator or business).

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN } from './notes-core.mjs';

const GRAPH = 'https://graph.facebook.com';
export const REDIRECT_URI = `${ADMIN_ORIGIN}/admin/api/instagram/callback`;
const LOGIN_KEY = 'instagram:login';
const RECONNECT = { instagram: 'reconnect' };
const PUBLISH = 'instagram_content_publish';

const version = (env) => (/^v\d+\.\d+$/.test(env.INSTAGRAM_VERSION || '') ? env.INSTAGRAM_VERSION : 'v23.0');
export const isSetUp = (env) => !!(env.INSTAGRAM_APP_ID && env.INSTAGRAM_APP_SECRET && env.INSTAGRAM_CONFIG_ID && env.ADMIN_KV);
function needSetup(env) {
  if (!env.INSTAGRAM_APP_ID || !env.INSTAGRAM_APP_SECRET || !env.INSTAGRAM_CONFIG_ID) {
    throw new HttpError(503, 'Instagram is not set up yet: add INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET and INSTAGRAM_CONFIG_ID in Cloudflare.');
  }
  if (!env.ADMIN_KV) throw new HttpError(503, 'Instagram needs the ADMIN_KV storage binding in Cloudflare.');
}

export async function connectUrl(env) {
  needSetup(env);
  const state = crypto.randomUUID();
  await env.ADMIN_KV.put(`instagram:state:${state}`, '1', { expirationTtl: 600 });
  // Unified login takes the configuration instead of a list of permissions.
  const q = new URLSearchParams({
    client_id: env.INSTAGRAM_APP_ID, redirect_uri: REDIRECT_URI, config_id: env.INSTAGRAM_CONFIG_ID,
    response_type: 'code', override_default_response_type: 'true', state,
  });
  return `https://www.facebook.com/${version(env)}/dialog/oauth?${q}`;
}

async function graphJson(r) {
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, j, msg: j?.error?.error_user_msg || j?.error?.message || String(r.status) };
}

/** Which Instagram account the login may post to: Meta lists it on the token's publish permission. */
async function pickAccount(env, token) {
  const app = `${env.INSTAGRAM_APP_ID}|${env.INSTAGRAM_APP_SECRET}`;
  const d = await graphJson(await fetch(`${GRAPH}/${version(env)}/debug_token?${new URLSearchParams({ input_token: token, access_token: app })}`));
  if (!d.ok) throw new HttpError(502, `Meta would not check the new login: ${d.msg}`);
  const data = d.j?.data || {};
  if (data.is_valid === false) throw new HttpError(502, 'Meta says the new login is not valid. Press Connect again.');
  const scopes = data.scopes || [];
  if (scopes.length && !scopes.includes(PUBLISH)) {
    throw new HttpError(400, 'The login has no permission to publish. In the Meta app, add instagram_content_publish to the Unified login configuration, then connect again.');
  }
  const expiresAt = Number(data.expires_at) || 0;
  const granular = data.granular_scopes || [];
  const targets = (pred) => [...new Set(granular.filter((g) => pred(g.scope)).flatMap((g) => (g.target_ids || []).map(String)))];
  // Meta names the picked account on the publish permission; some logins only name it on
  // another Instagram permission, or only name the Facebook Page the account is linked to.
  let found = targets((s) => s === PUBLISH);
  if (!found.length) found = targets((s) => s.startsWith('instagram_'));
  if (!found.length) found = await assignedAccounts(env, token);
  if (!found.length) found = await accountsFromPages(env, token, targets((s) => s.startsWith('pages_')));
  const wanted = String(env.INSTAGRAM_ACCOUNT_ID || '').trim();
  if (wanted) {
    if (found.length && !found.includes(wanted)) throw new HttpError(400, 'The Instagram account in INSTAGRAM_ACCOUNT_ID was not picked when you connected. Connect again and pick it.');
    return { id: wanted, expiresAt };
  }
  if (found.length > 1) throw new HttpError(400, 'More than one Instagram account was picked. Connect again and pick only the one to post to.');
  if (!found.length) {
    const got = scopes.length ? scopes.join(', ') : 'none listed';
    throw new HttpError(400, `Meta did not say which Instagram account was picked. The login came back with these permissions: ${got}. Make sure the Instagram account is added to your business portfolio and picked when you connect, or put its id in Cloudflare as INSTAGRAM_ACCOUNT_ID.`);
  }
  return { id: found[0], expiresAt };
}

/** The Instagram accounts the business portfolio gave this system-user login. */
async function assignedAccounts(env, token) {
  const r = await graphJson(await fetch(`${GRAPH}/${version(env)}/me/assigned_instagram_accounts?fields=id,username&limit=100`, { headers: { Authorization: `Bearer ${token}` } }));
  return r.ok ? [...new Set((r.j?.data || []).map((a) => String(a.id)).filter(Boolean))] : [];
}

/** The Instagram accounts linked to the Facebook Pages this login can see. */
async function accountsFromPages(env, token, pageIds) {
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const ids = new Set();
  const add = (p) => { const id = p?.instagram_business_account?.id; if (id) ids.add(String(id)); };
  for (const page of pageIds.slice(0, 10)) {
    const r = await graphJson(await fetch(`${GRAPH}/${version(env)}/${encodeURIComponent(page)}?fields=instagram_business_account`, auth));
    if (r.ok) add(r.j);
  }
  if (!ids.size) {
    const r = await graphJson(await fetch(`${GRAPH}/${version(env)}/me/accounts?fields=instagram_business_account&limit=50`, auth));
    if (r.ok) for (const p of r.j?.data || []) add(p);
  }
  return [...ids];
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
  const t = await graphJson(await fetch(`${GRAPH}/${version(env)}/oauth/access_token?${new URLSearchParams({
    client_id: env.INSTAGRAM_APP_ID, client_secret: env.INSTAGRAM_APP_SECRET, redirect_uri: REDIRECT_URI, code,
  })}`));
  if (!t.ok || !t.j?.access_token) throw new HttpError(502, `Meta refused the sign-in: ${t.msg}`);
  const token = t.j.access_token;
  const acct = await pickAccount(env, token);
  // A system-user login never runs out (expires_at 0); a user login says when it does.
  const expiresAt = acct.expiresAt ? acct.expiresAt * 1000 : 0;
  const login = { token, id: acct.id, username: '', expiresAt, renewedAt: Date.now() };
  const me = await (await call(env, login, 'GET', `/${acct.id}?fields=username,name`)).json().catch(() => ({}));
  login.username = me.username || '';
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(login));
  return { username: login.username, expiresAt: login.expiresAt };
}

async function readLogin(env) {
  try { return JSON.parse((await env.ADMIN_KV.get(LOGIN_KEY)) || 'null'); } catch { return null; }
}

const lasts = (login) => !login.expiresAt || login.expiresAt > Date.now() + 60_000;

export async function loginStatus(env) {
  if (!isSetUp(env)) return { setup: false, connected: false };
  const login = await readLogin(env);
  if (!login?.token) return { setup: true, connected: false };
  return { setup: true, connected: lasts(login), name: login.username ? `@${login.username}` : '', expiresAt: login.expiresAt || null };
}

/** The login. A system-user login never runs out, so there is nothing to renew. */
export async function requireLogin(env) {
  needSetup(env);
  const login = await readLogin(env);
  if (!login?.token || !login.id) throw new HttpError(409, 'Connect Instagram first.', RECONNECT);
  if (!lasts(login)) throw new HttpError(409, 'Your Instagram login ran out. Press Connect Instagram, then retry.', RECONNECT);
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
  // Meta's code and subcode say why (its short message often doesn't): keep them in the error.
  const why = [e.code && `code ${e.code}`, e.error_subcode && `subcode ${e.error_subcode}`, e.fbtrace_id && `trace ${e.fbtrace_id}`].filter(Boolean).join(', ');
  throw new HttpError(502, `Instagram error ${r.status}${why ? ` (${why})` : ''}: ${e.error_user_msg || e.message || r.statusText}`);
}

/** Step 1: Instagram starts fetching the video. Returns the container id.
 * Every video goes out twice (owner's choice, 2026-12-18): a normal Reel, and a trial Reel (trial: true)
 * shown to non-followers first. The trial never graduates by itself (MANUAL), so followers never get the
 * same video twice; he can still graduate it by hand in the Instagram app. */
export const TRIAL = { graduation_strategy: 'MANUAL' };
export async function startReel(env, login, { videoUrl, caption, trial = false }) {
  const body = { media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: true, ...(trial ? { trial_params: TRIAL } : {}) };
  const j = await (await call(env, login, 'POST', `/${login.id}/media`, body)).json().catch(() => ({}));
  if (!j?.id) throw new HttpError(502, `Instagram did not take the ${trial ? 'trial ' : ''}Reel.`);
  return String(j.id);
}

/* ─── Carousels (swipe posts): one container per picture, then one CAROUSEL container ─── */
export const MAX_CAROUSEL = 10;

/** Step 1 for a carousel: Instagram fetches each JPEG (imageUrls, 2-10), then holds the carousel. Returns its container id. */
export async function startCarousel(env, login, { imageUrls, caption }) {
  if (imageUrls.length < 2 || imageUrls.length > MAX_CAROUSEL) throw new HttpError(400, `Instagram carousels take 2 to ${MAX_CAROUSEL} pictures.`);
  const children = [];
  for (const url of imageUrls) {
    const j = await (await call(env, login, 'POST', `/${login.id}/media`, { image_url: url, is_carousel_item: true })).json().catch(() => ({}));
    if (!j?.id) throw new HttpError(502, `Instagram did not take slide ${children.length + 1}.`);
    children.push(String(j.id));
  }
  const j = await (await call(env, login, 'POST', `/${login.id}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption })).json().catch(() => ({}));
  if (!j?.id) throw new HttpError(502, 'Instagram did not take the carousel.');
  return String(j.id);
}

/** Step 2 for a carousel: 'ready' | 'busy', or throws with Instagram's reason. */
export async function carouselState(env, login, container) {
  const j = await (await call(env, login, 'GET', `/${container}?fields=status_code,status`)).json().catch(() => ({}));
  if (j.status_code === 'FINISHED' || j.status_code === 'PUBLISHED') return 'ready';
  if (j.status_code === 'ERROR') throw new HttpError(502, `Instagram could not process the carousel: ${j.status || 'no reason given'}. Slides must be JPEGs.`);
  if (j.status_code === 'EXPIRED') throw new HttpError(502, 'Instagram’s copy of the carousel expired before the slot. Retry to send it again.');
  return 'busy';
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

/** Step 3: publish. Returns the post's address. what: 'Reel' or 'carousel' (for the error text). */
export async function publishReel(env, login, container, what = 'Reel') {
  const j = await (await call(env, login, 'POST', `/${login.id}/media_publish`, { creation_id: container })).json().catch(() => ({}));
  if (!j?.id) throw new HttpError(502, `Instagram took the ${what} but did not say where it is. Check your profile before retrying.`);
  const p = await call(env, login, 'GET', `/${j.id}?fields=permalink`).then((r) => r.json()).catch(() => ({}));
  return /^https:\/\/www\.instagram\.com\//.test(p?.permalink || '') ? p.permalink : `https://www.instagram.com/${login.username || ''}`;
}
