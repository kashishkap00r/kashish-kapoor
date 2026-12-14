// LinkedIn cross-posting for the admin: connect once, then post a note to
// your own profile from the "Published" screen.
//
// Env (Cloudflare Pages → Settings):
//   LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET   from the LinkedIn developer app
//   ADMIN_KV          a KV namespace binding: holds the LinkedIn login and a
//                     "posted" mark per note (so a retry never posts twice)
//   LINKEDIN_VERSION  optional YYYYMM API version; default two months back
//
// LinkedIn gives apps like this no refresh token: a login lasts about 60 days,
// then the admin shows "Reconnect LinkedIn" (one tap).

import { HttpError } from './http-error.mjs';
import { ADMIN_ORIGIN } from './notes-core.mjs';

const AUTH = 'https://www.linkedin.com/oauth/v2';
const API = 'https://api.linkedin.com';
const SCOPES = 'openid profile w_member_social';
export const REDIRECT_URI = `${ADMIN_ORIGIN}/admin/api/linkedin/callback`;
export const POST_LIMIT = 3000;
const LOGIN_KEY = 'linkedin:login';
export const postedKey = (slug) => `linkedin:posted:${slug}`;

export const isSetUp = (env) => !!(env.LINKEDIN_CLIENT_ID && env.LINKEDIN_CLIENT_SECRET && env.ADMIN_KV);
function needSetup(env) {
  if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET) throw new HttpError(503, 'LinkedIn is not set up yet: add LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET in Cloudflare.');
  if (!env.ADMIN_KV) throw new HttpError(503, 'LinkedIn needs the ADMIN_KV storage binding in Cloudflare.');
}

/** The API version header LinkedIn requires (it supports about a year back). */
export function apiVersion(env = {}, now = new Date()) {
  if (/^\d{6}$/.test(env.LINKEDIN_VERSION || '')) return env.LINKEDIN_VERSION;
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1));
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Post text in LinkedIn's "little text" format: these characters are markup unless escaped. */
export const escapeCommentary = (text) => String(text).replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`);

/* ─── Connect (OAuth) ─── */

export async function connectUrl(env) {
  needSetup(env);
  const state = crypto.randomUUID();
  await env.ADMIN_KV.put(`linkedin:state:${state}`, '1', { expirationTtl: 600 });
  const q = new URLSearchParams({ response_type: 'code', client_id: env.LINKEDIN_CLIENT_ID, redirect_uri: REDIRECT_URI, state, scope: SCOPES });
  return `${AUTH}/authorization?${q}`;
}

export async function finishConnect(env, params) {
  needSetup(env);
  // LinkedIn sends its error text already HTML-encoded (&quot;); decode so the page escapes it once.
  const plain = (t) => String(t).replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  if (params.get('error')) throw new HttpError(400, `LinkedIn said no: ${plain(params.get('error_description') || params.get('error'))}`);
  const state = params.get('state') || '';
  const code = params.get('code') || '';
  if (!state || !code || !(await env.ADMIN_KV.get(`linkedin:state:${state}`))) {
    throw new HttpError(400, 'This LinkedIn sign-in is old or was not started from your admin. Press Connect again.');
  }
  await env.ADMIN_KV.delete(`linkedin:state:${state}`);

  const tr = await fetch(`${AUTH}/accessToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: env.LINKEDIN_CLIENT_ID, client_secret: env.LINKEDIN_CLIENT_SECRET }),
  });
  const tok = await tr.json().catch(() => ({}));
  if (!tr.ok || !tok.access_token) throw new HttpError(502, `LinkedIn refused the sign-in: ${tok.error_description || tok.error || tr.status}`);

  const ur = await fetch(`${API}/v2/userinfo`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
  const me = await ur.json().catch(() => ({}));
  if (!ur.ok || !me.sub) throw new HttpError(502, 'LinkedIn signed you in but would not say who you are. Check the app has "Sign In with LinkedIn using OpenID Connect".');

  const login = { token: tok.access_token, expiresAt: Date.now() + (Number(tok.expires_in) || 0) * 1000, person: `urn:li:person:${me.sub}`, name: me.name || '' };
  await env.ADMIN_KV.put(LOGIN_KEY, JSON.stringify(login));
  return { name: login.name, expiresAt: login.expiresAt };
}

async function readLogin(env) {
  try { return JSON.parse((await env.ADMIN_KV.get(LOGIN_KEY)) || 'null'); } catch { return null; }
}

/** What the admin shows: set up? connected? as whom, until when? */
export async function loginStatus(env) {
  if (!isSetUp(env)) return { setup: false, connected: false };
  const login = await readLogin(env);
  if (!login?.token) return { setup: true, connected: false };
  return { setup: true, connected: login.expiresAt > Date.now() + 60_000, name: login.name, expiresAt: login.expiresAt };
}

const RECONNECT = { linkedin: 'reconnect' };
export async function requireLogin(env) {
  needSetup(env);
  const login = await readLogin(env);
  if (!login?.token) throw new HttpError(409, 'Connect LinkedIn first.', RECONNECT);
  if (login.expiresAt <= Date.now() + 60_000) throw new HttpError(409, 'Your LinkedIn login ran out. Press Reconnect LinkedIn, then post again.', RECONNECT);
  return login;
}

/* ─── Posting ─── */

async function call(env, login, method, path, body) {
  const r = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${login.token}`,
      'LinkedIn-Version': apiVersion(env),
      'X-Restli-Protocol-Version': '2.0.0',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.ok) return r;
  const msg = (await r.json().catch(() => ({}))).message || r.statusText;
  if (r.status === 401) throw new HttpError(409, 'LinkedIn no longer accepts the login. Press Reconnect LinkedIn, then post again.', RECONNECT);
  if (r.status === 403) throw new HttpError(502, `LinkedIn refused: ${msg}. Check the app has "Share on LinkedIn".`);
  if (r.status === 426 || /version/i.test(msg)) throw new HttpError(502, `LinkedIn refused API version ${apiVersion(env)}: ${msg}. Set LINKEDIN_VERSION (YYYYMM) in Cloudflare.`);
  if (r.status === 429) throw new HttpError(503, 'LinkedIn says too many posts today. Try again tomorrow.');
  throw new HttpError(502, `LinkedIn error ${r.status}: ${msg}`);
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Upload one JPEG; LinkedIn returns an image id to attach to the post. */
async function uploadImage(env, login, bytes, wait) {
  const init = await (await call(env, login, 'POST', '/rest/images?action=initializeUpload', { initializeUploadRequest: { owner: login.person } })).json();
  const { uploadUrl, image } = init?.value || {};
  if (!uploadUrl || !image) throw new HttpError(502, 'LinkedIn did not give a place to upload the picture.');
  const put = await fetch(uploadUrl, { method: 'PUT', headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'image/jpeg' }, body: bytes });
  if (!put.ok) throw new HttpError(502, `LinkedIn would not take the picture (${put.status}).`);
  // LinkedIn processes pictures in the background; a post that names one too early can fail.
  for (let i = 0; i < 8; i++) {
    const s = await (await call(env, login, 'GET', `/rest/images/${encodeURIComponent(image)}`)).json().catch(() => ({}));
    if (s?.status === 'AVAILABLE') break;
    if (s?.status === 'PROCESSING_FAILED') throw new HttpError(502, 'LinkedIn could not process a picture.');
    await wait(1000);
  }
  return image;
}

/** Upload one PDF; LinkedIn returns a document id to attach to the post. */
async function uploadDocument(env, login, bytes, wait) {
  const init = await (await call(env, login, 'POST', '/rest/documents?action=initializeUpload', { initializeUploadRequest: { owner: login.person } })).json();
  const { uploadUrl, document } = init?.value || {};
  if (!uploadUrl || !document) throw new HttpError(502, 'LinkedIn did not give a place to upload the PDF.');
  const put = await fetch(uploadUrl, { method: 'PUT', headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/pdf' }, body: bytes });
  if (!put.ok) throw new HttpError(502, `LinkedIn would not take the PDF (${put.status}).`);
  for (let i = 0; i < 20; i++) {
    const s = await (await call(env, login, 'GET', `/rest/documents/${encodeURIComponent(document)}`)).json().catch(() => ({}));
    if (s?.status === 'AVAILABLE') return document;
    if (s?.status === 'PROCESSING_FAILED') throw new HttpError(502, 'LinkedIn could not process the PDF (over 300 pages, or a protected file?).');
    await wait(1500);
  }
  throw new HttpError(503, 'LinkedIn is still processing the PDF. Tap Post again in a minute.');
}

/**
 * Post to the member's own profile. pictures: [{ bytes, alt }] (JPEG);
 * document: { bytes, title } (a PDF; wins over pictures). Returns the post's address.
 */
export async function createPost(env, login, { text, pictures = [], article, document }, { wait = pause } = {}) {
  if (document) {
    const id = await uploadDocument(env, login, document.bytes, wait);
    return publishPost(env, login, text, { media: { id, title: String(document.title || '').slice(0, 400) } });
  }
  const imgs = [];
  for (const p of pictures) imgs.push({ id: await uploadImage(env, login, p.bytes, wait), altText: String(p.alt || '').slice(0, 4000) });
  const content = imgs.length === 1 ? { media: { id: imgs[0].id, altText: imgs[0].altText } }
    : imgs.length > 1 ? { multiImage: { images: imgs } }
    : article ? { article: { source: article.url, title: String(article.title || '').slice(0, 400) } }
    : null;
  return publishPost(env, login, text, content);
}

/** A carousel's PDF, uploaded ahead of the slot (LinkedIn processes it). Returns the document id. */
export const uploadPdf = (env, login, bytes, { wait = pause } = {}) => uploadDocument(env, login, bytes, wait);
/** Posts an uploaded PDF as a swipeable document post. Returns the post's address. */
export const postPdf = (env, login, { text, document, title }) => publishPost(env, login, text, { media: { id: document, title: String(title || '').slice(0, 400) } });

async function publishPost(env, login, text, content) {
  const r = await call(env, login, 'POST', '/rest/posts', {
    author: login.person,
    commentary: escapeCommentary(text),
    visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
    ...(content ? { content } : {}),
  });
  const urn = r.headers.get('x-restli-id');
  if (!urn) throw new HttpError(502, 'LinkedIn took the post but did not say where it is. Check your profile before posting again.');
  return `https://www.linkedin.com/feed/update/${urn}/`;
}

/* ─── Video (for the video calendar) ─── */

/**
 * Uploads a video in the parts LinkedIn asks for. read(offset, length) gives the bytes of one
 * part (a stream or ArrayBuffer). Returns the video id; LinkedIn then processes it.
 */
export async function uploadVideo(env, login, { size, read }) {
  const init = await (await call(env, login, 'POST', '/rest/videos?action=initializeUpload', {
    initializeUploadRequest: { owner: login.person, fileSizeBytes: size, uploadCaptions: false, uploadThumbnail: false },
  })).json();
  const { video, uploadInstructions, uploadToken } = init?.value || {};
  if (!video || !Array.isArray(uploadInstructions) || !uploadInstructions.length) throw new HttpError(502, 'LinkedIn did not give a place to upload the video.');
  const parts = [];
  for (const u of uploadInstructions) {
    if (!/^https:\/\//.test(u.uploadUrl || '')) throw new HttpError(502, 'LinkedIn gave a bad upload address.');
    const length = Number(u.lastByte) - Number(u.firstByte) + 1;
    const put = await fetch(u.uploadUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/octet-stream', 'Content-Length': String(length) },
      body: await read(Number(u.firstByte), length),
      duplex: 'half', // a streamed body (Node needs this; Cloudflare ignores it)
    });
    if (!put.ok) throw new HttpError(502, `LinkedIn would not take part of the video (${put.status}).`);
    const etag = put.headers.get('etag') || put.headers.get('ETag');
    if (!etag) throw new HttpError(502, 'LinkedIn took part of the video but did not confirm it.');
    parts.push(etag);
  }
  await call(env, login, 'POST', '/rest/videos?action=finalizeUpload', {
    finalizeUploadRequest: { video, uploadToken: uploadToken || '', uploadedPartIds: parts },
  });
  return video;
}

/** 'ready' | 'busy', or throws if LinkedIn could not process the video. */
export async function videoState(env, login, video) {
  const s = await (await call(env, login, 'GET', `/rest/videos/${encodeURIComponent(video)}`)).json().catch(() => ({}));
  if (s?.status === 'AVAILABLE') return 'ready';
  if (s?.status === 'PROCESSING_FAILED') throw new HttpError(502, `LinkedIn could not process the video${s.processingFailureReason ? `: ${s.processingFailureReason}` : ''}.`);
  return 'busy';
}

/** Posts a processed video to the member's profile. Returns the post's address. */
export const postVideo = (env, login, { text, video, title }) =>
  publishPost(env, login, text, { media: { id: video, title: String(title || '').slice(0, 400) } });
