// The video planner's server side, behind the same login gate as the rest of the admin API
// (notes-api.mjs calls plannerRoute after checkAccess and the same-origin check).
//
// Storage: Cloudflare KV (the ADMIN_KV binding), never the public repo.
//   planner:board        { items, updated }            the board
//   planner:script:<id>  { text, updated, by }         one script per video
//   planner:guide        text                          how scripts are written (editable in the admin)
//
// Script writing: ANTHROPIC_API_KEY (a Cloudflare Pages secret). Without it the
// planner still works; only "Write script" answers that the key is missing.

import Anthropic from '@anthropic-ai/sdk';
import { HttpError } from './http-error.mjs';
import {
  applyChanges, emptyBoard, cleanScript, PlannerError, atLeast, MAX_GUIDE, STATUSES,
} from './planner-core.mjs';

export const BOARD_KEY = 'planner:board';
export const GUIDE_KEY = 'planner:guide';
export const scriptKey = (id) => `planner:script:${id}`;
export const SCRIPT_MODEL = 'claude-opus-5-5';
const ID = /^[a-z0-9]{4,40}$/;

// The default guide. Your own method can replace it from the planner ("Script guide").
export const DEFAULT_GUIDE = `You write scripts for Kashish Kapoor's short vertical videos (YouTube Shorts, Instagram Reels, LinkedIn). Kashish records the voiceover on camera; graphics are added in the edit.

How a good script works:
- It makes one limited point. Write it first as one sentence: "X, because Y". Everything in the script serves that sentence; anything that doesn't is cut, however interesting.
- It is a chain. Each line answers the question the line before raised, and raises the next one. Lines join with so, but, because, that's why, and yet. A new example enters through a question, never as "another example".
- The hook is something the viewer already feels or assumes, then the obvious question about it. The video answers their question.
- The core cause gets the most lines. Nuance makes the same point stronger (mechanism, scale, the obvious objection, the consequence, why it persists); it never adds a second point.
- Close on what it means, with one line worth repeating.
- Spoken, plain English: short sentences, the way Kashish would say it out loud. No jargon without a gloss. 35 to 60 seconds, about 90 to 150 words.
- Use only facts from the note. Never invent a number. If the note's claim needs checking, say so under Checks.

Layout for each line: Face (hook, the point, the takeaway), Split (a proof beside Kashish), or Full graphic (dense numbers). One diagram that builds as the chain moves, not a new graphic per fact.

Reply in Markdown with exactly these parts:
**Point:** one sentence.
**Chain:** one line of arrows.
Then a table: | # | Voiceover | Layout | On screen |
**Left out:** up to 3 short bullets of true but off-point material.
**Checks:** up to 4 short bullets, only what could make a line wrong on air.
Nothing else: no preamble, no sign-off.`;

/* ─── KV ─── */
function kv(env) {
  if (!env.ADMIN_KV) throw new HttpError(503, 'The planner needs the ADMIN_KV storage binding in Cloudflare.');
  return env.ADMIN_KV;
}
async function readBoard(env) {
  const raw = await kv(env).get(BOARD_KEY);
  if (!raw) return emptyBoard();
  try {
    const b = JSON.parse(raw);
    return { items: Array.isArray(b.items) ? b.items : [], updated: b.updated || 0 };
  } catch { return emptyBoard(); }
}
const writeBoard = (env, board) => kv(env).put(BOARD_KEY, JSON.stringify(board));
const findItem = (board, id) => {
  if (!ID.test(String(id || ''))) throw new HttpError(400, 'Which video?');
  const it = board.items.find((i) => i.id === id);
  if (!it) throw new HttpError(404, 'That video is no longer on the planner.');
  return it;
};
async function readScript(env, id) {
  const raw = await kv(env).get(scriptKey(id));
  if (!raw) return { text: '', updated: 0, by: '' };
  try { return JSON.parse(raw); } catch { return { text: '', updated: 0, by: '' }; }
}
const guideOf = async (env) => (await kv(env).get(GUIDE_KEY)) || DEFAULT_GUIDE;

/** Marks an item as having (or not having) a script, and moves it up to Scripted when one is written. */
async function markScript(env, id, has, { promote = false } = {}) {
  const board = await readBoard(env);
  const it = board.items.find((i) => i.id === id);
  if (!it) return board;
  it.hasScript = has;
  if (promote && has) it.status = atLeast(it.status, 'Scripted');
  it.updated = Date.now();
  board.updated = it.updated;
  await writeBoard(env, board);
  return board;
}

/* ─── Writing a script with Claude ─── */

/** The model call, kept apart so tests can see exactly what is sent. */
export async function callClaude(env, { system, prompt }) {
  if (!env.ANTHROPIC_API_KEY) {
    throw new HttpError(503, 'Script writing needs an ANTHROPIC_API_KEY secret in Cloudflare Pages settings.');
  }
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 180_000 });
  let msg;
  try {
    msg = await client.beta.messages.create({
      model: SCRIPT_MODEL,
      max_tokens: 12000,
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system,
      messages: [{ role: 'user', content: prompt }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      throw new HttpError(502, 'Anthropic refused the API key. Check ANTHROPIC_API_KEY in Cloudflare.');
    }
    if (e instanceof Anthropic.RateLimitError) throw new HttpError(429, 'Anthropic is busy (rate limit). Try again in a minute.');
    if (e instanceof Anthropic.APIConnectionTimeoutError) throw new HttpError(504, 'Writing the script took too long. Try again.');
    if (e instanceof Anthropic.APIError) throw new HttpError(502, `Anthropic answered with an error${e.status ? ` (${e.status})` : ''}. Try again.`);
    throw e;
  }
  if (msg.stop_reason === 'refusal') throw new HttpError(422, 'Claude declined to write this script. Try editing the note or the guide.');
  const out = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  if (!out) throw new HttpError(502, 'Claude sent back an empty script. Try again.');
  if (msg.stop_reason === 'max_tokens') return `${out}\n\n_(The script was cut off. Write it again, or shorten the note.)_`;
  return out;
}

function promptFor(item, note) {
  const parts = [`Write the script for this video.`, `Working title: ${item.title}`];
  if (item.line) parts.push(`The video in one line (Kashish's planner): ${item.line}`);
  if (item.notes) parts.push(`Kashish's notes for this video:\n${item.notes}`);
  if (note) {
    parts.push(`The source note, "${note.title}" (${note.url}):\n<note>\n${note.body}\n</note>`);
  } else {
    parts.push('There is no source note; work only from the title and notes above, and flag every fact under Checks.');
  }
  return parts.join('\n\n');
}

/* ─── Router ─── */

/**
 * Handles /admin/api/planner/*. Returns a Response, or null when the route isn't the planner's.
 * helpers.readNote(slug) → { title, body, url } | null  (reads the note from GitHub)
 */
export async function plannerRoute(key, request, env, q, helpers, { json, readJson }) {
  try {
    switch (key) {
      case 'GET planner':
        return json({ board: await readBoard(env), canWrite: !!env.ANTHROPIC_API_KEY, statuses: STATUSES });
      case 'POST planner/items': {
        const body = await readJson(request);
        const board = applyChanges(await readBoard(env), { upsert: body.upsert || [], remove: body.remove || [] });
        // Drop the scripts of removed videos.
        for (const id of body.remove || []) if (ID.test(String(id))) await kv(env).delete(scriptKey(id));
        await writeBoard(env, board);
        return json({ board });
      }
      case 'GET planner/script': {
        const id = q.get('id') || '';
        findItem(await readBoard(env), id);
        return json(await readScript(env, id));
      }
      case 'POST planner/script': {
        const { id, text } = await readJson(request);
        findItem(await readBoard(env), id);
        const clean = cleanScript(text);
        if (clean.trim()) await kv(env).put(scriptKey(id), JSON.stringify({ text: clean, updated: Date.now(), by: 'you' }));
        else await kv(env).delete(scriptKey(id));
        const board = await markScript(env, id, !!clean.trim());
        return json({ ok: true, board });
      }
      case 'POST planner/write': {
        const { id } = await readJson(request);
        const item = findItem(await readBoard(env), id);
        const note = item.slug ? await helpers.readNote(item.slug) : null;
        if (item.slug && !note) throw new HttpError(404, 'The note for this video no longer exists.');
        const text = cleanScript(await callClaude(env, { system: await guideOf(env), prompt: promptFor(item, note) }));
        const script = { text, updated: Date.now(), by: SCRIPT_MODEL };
        await kv(env).put(scriptKey(id), JSON.stringify(script));
        const board = await markScript(env, id, true, { promote: true });
        return json({ script, board });
      }
      case 'GET planner/guide':
        return json({ text: await guideOf(env), isDefault: !(await kv(env).get(GUIDE_KEY)) });
      case 'POST planner/guide': {
        const { text } = await readJson(request);
        const t = String(text ?? '').trim();
        if (t.length > MAX_GUIDE) throw new HttpError(413, 'That guide is too long.');
        if (t) await kv(env).put(GUIDE_KEY, t); else await kv(env).delete(GUIDE_KEY);
        return json({ text: t || DEFAULT_GUIDE, isDefault: !t });
      }
      default:
        return null;
    }
  } catch (e) {
    if (e instanceof PlannerError) throw new HttpError(400, e.message);
    throw e;
  }
}
