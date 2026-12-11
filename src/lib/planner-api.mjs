// The video planner's server side, behind the same login gate as the rest of the admin API
// (notes-api.mjs calls plannerRoute after checkAccess and the same-origin check).
//
// Storage: Cloudflare KV (the ADMIN_KV binding), never the public repo.
//   planner:board        { items, updated }                      the board
//   planner:script:<id>  { text, updated, by }                   the script you record
//   planner:draft:<id>:<model>  one model's latest draft (kept a day, until judged)
//   planner:drafts:<id>  { drafts, verdict, chosen }             the judged drafts and the judge's verdict
//   planner:guide        text                                    how scripts are written (editable)
//   planner:settings     { drafters, judge }                     which models write and judge
//   planner:stats        { models: { id: counts } }              which models win, to learn what works
//
// Writing: OPENROUTER_API_KEY (a Cloudflare Pages secret). Each drafter model writes a draft
// through OpenRouter; code checks it (script-harness.mjs) and asks for one repair if it fails;
// then a judge picks the best draft. The judge is Claude when ANTHROPIC_API_KEY is set (a few
// cents a video), otherwise an OpenRouter model. Without OPENROUTER_API_KEY you type scripts in.

import Anthropic from '@anthropic-ai/sdk';
import { HttpError } from './http-error.mjs';
import {
  applyChanges, emptyBoard, cleanScript, PlannerError, atLeast, MAX_GUIDE, STATUSES,
} from './planner-core.mjs';
import {
  FORMAT, parseScript, checkScript, repairPrompt, JUDGE_SYSTEM, judgePrompt, parseVerdict,
} from './script-harness.mjs';

export const BOARD_KEY = 'planner:board';
export const GUIDE_KEY = 'planner:guide';
export const SETTINGS_KEY = 'planner:settings';
export const STATS_KEY = 'planner:stats';
export const scriptKey = (id) => `planner:script:${id}`;
export const draftsKey = (id) => `planner:drafts:${id}`;
export const oneDraftKey = (id, model) => `planner:draft:${id}:${model.replace(/[^a-z0-9._-]/gi, '_')}`;
const RUN = /^[a-z0-9]{4,40}$/;
export const JUDGE_MODEL = 'claude-opus-5-5';
export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
// Picked Dec 2026 from OpenRouter's listings and public writing rankings: Kimi K3.1 Pro and GLM 5.3
// rank near the top for prose; DeepSeek V4.1 Flash costs almost nothing. Editable in the admin.
export const DEFAULT_SETTINGS = { drafters: ['moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3', 'deepseek/deepseek-v4.1-flash'], judge: 'auto' };
const MODEL_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i;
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

Layout for each line: Face (hook, the point, the takeaway), Split (a proof beside Kashish), or Full graphic (dense numbers). One diagram that builds as the chain moves, not a new graphic per fact.`;

/* ─── KV ─── */
function kv(env) {
  if (!env.ADMIN_KV) throw new HttpError(503, 'The planner needs the ADMIN_KV storage binding in Cloudflare.');
  return env.ADMIN_KV;
}
export async function readBoard(env) {
  const raw = await kv(env).get(BOARD_KEY);
  if (!raw) return emptyBoard();
  try {
    const b = JSON.parse(raw);
    return { items: Array.isArray(b.items) ? b.items : [], updated: b.updated || 0 };
  } catch { return emptyBoard(); }
}
export const writeBoard = (env, board) => kv(env).put(BOARD_KEY, JSON.stringify(board));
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

/* ─── Settings and stats ─── */
async function readJsonKey(env, key, fallback) {
  const raw = await kv(env).get(key);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
export async function readSettings(env) {
  const s = await readJsonKey(env, SETTINGS_KEY, null);
  const drafters = Array.isArray(s?.drafters) ? s.drafters.filter((m) => MODEL_ID.test(m)) : [];
  return { drafters: drafters.length ? drafters : DEFAULT_SETTINGS.drafters, judge: typeof s?.judge === 'string' && s.judge ? s.judge : 'auto' };
}
function cleanSettings(raw) {
  const drafters = [...new Set((Array.isArray(raw?.drafters) ? raw.drafters : []).map((m) => String(m).trim()).filter(Boolean))];
  if (!drafters.length || drafters.length > 4) throw new HttpError(400, 'Pick 1 to 4 models to write drafts.');
  const bad = drafters.find((m) => !MODEL_ID.test(m));
  if (bad) throw new HttpError(400, `"${bad}" is not an OpenRouter model id (like moonshotai/kimi-k3.1-pro).`);
  const judge = String(raw?.judge || 'auto').trim();
  if (!['auto', 'claude'].includes(judge) && !MODEL_ID.test(judge)) throw new HttpError(400, 'The judge must be auto, claude or an OpenRouter model id.');
  return { drafters, judge };
}
/** Who judges: Claude if asked for (or auto with a key), else an OpenRouter model. */
function judgeOf(env, settings) {
  if (settings.judge === 'claude' || (settings.judge === 'auto' && env.ANTHROPIC_API_KEY)) return 'claude';
  return settings.judge === 'auto' ? settings.drafters[0] : settings.judge;
}
async function bumpStats(env, changes) {
  const st = await readJsonKey(env, STATS_KEY, { models: {} });
  st.models ||= {};
  for (const [model, field] of changes) {
    const m = (st.models[model] ||= { drafts: 0, passed: 0, wins: 0, picked: 0 });
    m[field] = (m[field] || 0) + 1;
  }
  await kv(env).put(STATS_KEY, JSON.stringify(st));
}

/* ─── Model calls (kept apart so tests can see exactly what is sent) ─── */

/** One chat call through OpenRouter. messages: [{ role, content }]. Returns the reply text. */
export async function callOpenRouter(env, { model, system, messages }) {
  if (!env.OPENROUTER_API_KEY) throw new HttpError(503, 'Script writing needs an OPENROUTER_API_KEY secret in Cloudflare Pages settings.');
  let r;
  try {
    r = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json', 'X-Title': 'Video planner' },
      body: JSON.stringify({ model, max_tokens: 16000, reasoning: { effort: 'medium', exclude: true }, messages: [{ role: 'system', content: system }, ...messages] }),
    });
  } catch { throw new HttpError(502, `Could not reach OpenRouter for ${model}. Try again.`); }
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 || r.status === 403) throw new HttpError(502, 'OpenRouter refused the API key. Check OPENROUTER_API_KEY in Cloudflare.');
  if (r.status === 402) throw new HttpError(402, 'Your OpenRouter credit has run out. Add credit on openrouter.ai.');
  if (r.status === 429) throw new HttpError(429, `${model} is busy on OpenRouter (rate limit). Try again in a minute.`);
  if (r.status === 400 || r.status === 404) throw new HttpError(400, `OpenRouter did not accept the model ${model}: ${data?.error?.message || r.status}. Check the model id in Script settings.`);
  if (!r.ok) throw new HttpError(502, `OpenRouter answered with an error (${r.status}) for ${model}. Try again.`);
  const choice = data.choices?.[0];
  const out = String(choice?.message?.content || '').trim();
  if (!out) throw new HttpError(502, `${model} sent back an empty answer. Try again.`);
  return out;
}

/** One Claude call (the judge). */
export async function callClaude(env, { system, prompt }) {
  if (!env.ANTHROPIC_API_KEY) throw new HttpError(503, 'Claude as judge needs an ANTHROPIC_API_KEY secret in Cloudflare Pages settings.');
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 180_000 });
  let msg;
  try {
    msg = await client.beta.messages.create({
      model: JUDGE_MODEL,
      max_tokens: 8000,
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
    if (e instanceof Anthropic.APIConnectionTimeoutError) throw new HttpError(504, 'Judging took too long. Try again.');
    if (e instanceof Anthropic.APIError) throw new HttpError(502, `Anthropic answered with an error${e.status ? ` (${e.status})` : ''}. Try again.`);
    throw e;
  }
  if (msg.stop_reason === 'refusal') throw new HttpError(422, 'Claude declined to judge these drafts.');
  const out = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  if (!out) throw new HttpError(502, 'Claude sent back an empty verdict. Try again.');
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
async function sourceOf(helpers, item) {
  const note = item.slug ? await helpers.readNote(item.slug) : null;
  if (item.slug && !note) throw new HttpError(404, 'The note for this video no longer exists.');
  return note;
}

/** Writes one draft with one model: write, check, and one repair pass if it fails the checks. */
export async function writeDraft(env, { model, guide, item, note }) {
  const system = `${guide}\n\n${FORMAT}`;
  const ask = { role: 'user', content: promptFor(item, note) };
  let text = await callOpenRouter(env, { model, system, messages: [ask] });
  let check = checkScript(parseScript(text), note?.body || '');
  let repaired = false;
  if (!check.ok) {
    const second = await callOpenRouter(env, { model, system, messages: [ask, { role: 'assistant', content: text }, { role: 'user', content: repairPrompt(check.problems) }] });
    const again = checkScript(parseScript(second), note?.body || '');
    // Keep whichever version has fewer problems.
    if (again.problems.length <= check.problems.length) { text = second; check = again; repaired = true; }
  }
  return { model, text: cleanScript(parseScript(text).text), ok: check.ok, problems: check.problems, words: check.words, seconds: check.seconds, repaired, updated: Date.now() };
}

/* ─── Router ─── */

/**
 * Handles /admin/api/planner/*. Returns a Response, or null when the route isn't the planner's.
 * helpers.readNote(slug) → { title, body, url } | null  (reads the note from GitHub)
 */
export async function plannerRoute(key, request, env, q, helpers, { json, readJson }) {
  try {
    switch (key) {
      case 'GET planner': {
        const settings = await readSettings(env);
        return json({
          board: await readBoard(env),
          canWrite: !!env.OPENROUTER_API_KEY,
          judge: judgeOf(env, settings),
          settings,
          statuses: STATUSES,
        });
      }
      case 'POST planner/items': {
        const body = await readJson(request);
        // A video with posts still to go out has to be unscheduled before it leaves the planner.
        if ((body.remove || []).length && helpers.beforeRemove) await helpers.beforeRemove(body.remove);
        const board = applyChanges(await readBoard(env), { upsert: body.upsert || [], remove: body.remove || [] });
        const drafters = (body.remove || []).length ? (await readSettings(env)).drafters : [];
        // Drop the scripts and drafts of removed videos.
        for (const id of body.remove || []) {
          if (!ID.test(String(id))) continue;
          await kv(env).delete(scriptKey(id));
          await kv(env).delete(draftsKey(id));
          for (const m of drafters) await kv(env).delete(oneDraftKey(id, m));
          if (helpers.dropVideo) await helpers.dropVideo(id);
        }
        await writeBoard(env, board);
        return json({ board });
      }
      case 'GET planner/script': {
        const id = q.get('id') || '';
        findItem(await readBoard(env), id);
        return json({ ...(await readScript(env, id)), drafts: await readJsonKey(env, draftsKey(id), null) });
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
      case 'POST planner/draft': {
        // One model's draft. The admin asks every drafter at once (same run), then asks for the judge.
        // Each draft has its own key, so drafts finishing together never overwrite each other.
        const { id, model, run } = await readJson(request);
        const settings = await readSettings(env);
        if (!settings.drafters.includes(model)) throw new HttpError(400, `${model} is not one of your script models.`);
        if (!RUN.test(String(run || ''))) throw new HttpError(400, 'Which writing run?');
        const item = findItem(await readBoard(env), id);
        const draft = await writeDraft(env, { model, guide: await guideOf(env), item, note: await sourceOf(helpers, item) });
        await kv(env).put(oneDraftKey(id, model), JSON.stringify({ ...draft, run }), { expirationTtl: 86400 });
        await bumpStats(env, [[model, 'drafts'], ...(draft.ok ? [[model, 'passed']] : [])]);
        const { text, ...meta } = draft;
        return json({ draft: meta });
      }
      case 'POST planner/judge': {
        const { id, run } = await readJson(request);
        const item = findItem(await readBoard(env), id);
        const settings = await readSettings(env);
        const rec = { drafts: [] };
        for (const m of settings.drafters) {
          const d = await readJsonKey(env, oneDraftKey(id, m), null);
          if (d && d.run === run) { delete d.run; rec.drafts.push(d); }
        }
        if (!rec.drafts.length) throw new HttpError(400, 'No drafts to judge yet.');
        // Drafts that pass the checks go to the judge; if none pass, all of them do.
        const pool = rec.drafts.filter((d) => d.ok).length ? rec.drafts.filter((d) => d.ok) : rec.drafts;
        const judge = judgeOf(env, settings);
        let verdict;
        if (pool.length === 1) {
          verdict = { winner: 0, scores: [], why: 'The only draft that passed the checks.', fixes: [] };
        } else {
          const note = await sourceOf(helpers, item);
          const prompt = judgePrompt(note, pool);
          const answer = judge === 'claude'
            ? await callClaude(env, { system: JUDGE_SYSTEM, prompt })
            : await callOpenRouter(env, { model: judge, system: JUDGE_SYSTEM, messages: [{ role: 'user', content: prompt }] });
          try { verdict = parseVerdict(answer, pool.length); } catch (e) { throw new HttpError(502, `${e.message} Try again.`); }
        }
        const win = pool[verdict.winner];
        const stored = {
          drafts: rec.drafts,
          verdict: { ...verdict, winner: rec.drafts.indexOf(win), scores: rec.drafts.map((d) => verdict.scores[pool.indexOf(d)] || null), judge: judge === 'claude' ? JUDGE_MODEL : judge, at: Date.now() },
          chosen: rec.drafts.indexOf(win),
        };
        await kv(env).put(draftsKey(id), JSON.stringify(stored));
        const script = { text: win.text, updated: Date.now(), by: win.model };
        await kv(env).put(scriptKey(id), JSON.stringify(script));
        await bumpStats(env, [[win.model, 'wins']]);
        const board = await markScript(env, id, true, { promote: true });
        return json({ script, drafts: stored, board });
      }
      case 'POST planner/choose': {
        // You prefer another draft than the judge's pick: it becomes the script, and it counts.
        const { id, index } = await readJson(request);
        findItem(await readBoard(env), id);
        const rec = await readJsonKey(env, draftsKey(id), { drafts: [] });
        const d = rec.drafts[Number(index)];
        if (!d) throw new HttpError(400, 'That draft is gone. Reload the video.');
        rec.chosen = Number(index);
        await kv(env).put(draftsKey(id), JSON.stringify(rec));
        const script = { text: d.text, updated: Date.now(), by: d.model };
        await kv(env).put(scriptKey(id), JSON.stringify(script));
        await bumpStats(env, [[d.model, 'picked']]);
        const board = await markScript(env, id, true, { promote: true });
        return json({ script, drafts: rec, board });
      }
      case 'GET planner/settings': {
        const settings = await readSettings(env);
        return json({
          settings,
          judge: judgeOf(env, settings),
          hasClaude: !!env.ANTHROPIC_API_KEY,
          hasOpenRouter: !!env.OPENROUTER_API_KEY,
          guide: await guideOf(env),
          guideIsDefault: !(await kv(env).get(GUIDE_KEY)),
          stats: await readJsonKey(env, STATS_KEY, { models: {} }),
        });
      }
      case 'POST planner/settings': {
        const body = await readJson(request);
        const settings = cleanSettings(body);
        await kv(env).put(SETTINGS_KEY, JSON.stringify(settings));
        if (body.guide !== undefined) {
          const t = String(body.guide ?? '').trim();
          if (t.length > MAX_GUIDE) throw new HttpError(413, 'That guide is too long.');
          if (t && t !== DEFAULT_GUIDE) await kv(env).put(GUIDE_KEY, t); else await kv(env).delete(GUIDE_KEY);
        }
        return json({ settings, judge: judgeOf(env, settings), guide: await guideOf(env), guideIsDefault: !(await kv(env).get(GUIDE_KEY)) });
      }
      default:
        return null;
    }
  } catch (e) {
    if (e instanceof PlannerError) throw new HttpError(400, e.message);
    throw e;
  }
}
