// The script harness: a fixed format, checks a script must pass, a repair prompt, and the
// judge's prompt and verdict. It lets cheaper models (through OpenRouter) write scripts
// without the quality slipping: every draft is parsed and checked by code, a failing draft
// gets one repair pass with its problems listed, and a judge picks the best of the drafts.
// Pure functions, no I/O (tested in script-harness.test.mjs).

export const LAYOUTS = ['Face', 'Split', 'Full graphic'];
export const WORDS = { min: 80, max: 170 }; // about 35 to 60 seconds spoken
export const ROWS = { min: 5, max: 14 };
export const HOOK_MAX_WORDS = 22;
export const WORDS_PER_SECOND = 2.7;

// Stock phrases that make a script sound machine-written. Matched as whole phrases, any case.
export const BANNED = [
  "in today's world", 'in this video', "let's dive in", 'dive into', 'delve', 'buckle up', 'game-changer', 'game changer',
  'unleash', 'revolutionize', 'navigate the', 'ever-evolving', 'tapestry', 'testament to', 'it is important to note',
  "it's important to note", "here's the thing", 'the secret', 'mind-blowing', 'you won\'t believe', 'smash that', 'like and subscribe',
  'stay tuned', 'in conclusion', 'ever wondered', 'little did', 'whopping', 'skyrocket',
];

/** The exact shape every draft must come back in. Appended to the writing guide. */
export const FORMAT = `Reply with exactly these parts, in this order, and nothing before or after them:

**Point:** one sentence in the form "X, because Y".
**Chain:** the steps of the argument on one line, joined with →.

| # | Voiceover | Layout | On screen |
|---|---|---|---|
| 1 | the hook, ${HOOK_MAX_WORDS} words at most | Face | what the viewer sees |
| 2 | … | Split | … |

**Left out:** up to 3 bullets of true but off-point material.
**Checks:** up to 4 bullets: anything that could make a line wrong on air.

Rules the code will check before anyone reads your script:
- ${ROWS.min} to ${ROWS.max} rows. All voiceover together is ${WORDS.min} to ${WORDS.max} words.
- Layout is exactly one of: ${LAYOUTS.join(', ')}. Row 1 is Face.
- Every number in the voiceover appears in the source note. Never invent or round a number into a new one.
- No hashtags, no emoji, no stage directions in the voiceover column.
- None of these phrases: ${BANNED.join('; ')}.`;

const words = (s) => (String(s).match(/[\p{L}\p{N}][\p{L}\p{N}'’.,%-]*/gu) || []).length;
const cell = (s) => String(s ?? '').replace(/\*\*/g, '').trim();

/** Strips what models add around the answer: reasoning tags, code fences, preambles. */
export function cleanOut(text) {
  let t = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^\s*```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/i, '');
  const at = t.search(/\*\*\s*Point\s*:?\s*\*\*/i);
  if (at > 0) t = t.slice(at);
  return t.trim();
}

/** Reads a script in the FORMAT above. Missing parts come back empty. */
export function parseScript(text) {
  const t = cleanOut(text);
  const part = (name) => {
    const m = new RegExp(`\\*\\*\\s*${name}\\s*:?\\s*\\*\\*\\s*:?\\s*([\\s\\S]*?)(?=\\n\\s*\\*\\*\\s*(?:Point|Chain|Left out|Checks)\\s*:?\\s*\\*\\*|\\n\\s*\\|\\s*#|$)`, 'i').exec(t);
    return m ? m[1].trim() : '';
  };
  const rows = [];
  for (const ln of t.split('\n')) {
    if (!/^\s*\|/.test(ln)) continue;
    const cells = ln.trim().replace(/^\||\|$/g, '').split('|').map(cell);
    if (cells.length < 4 || !/^\d+$/.test(cells[0])) continue; // header and divider rows
    rows.push({ n: Number(cells[0]), voice: cells[1], layout: cells[2], screen: cells.slice(3).join(' | ') });
  }
  const bullets = (s) => s.split('\n').map((x) => x.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean);
  return { point: part('Point'), chain: part('Chain'), rows, leftOut: bullets(part('Left out')), checks: bullets(part('Checks')), text: t };
}

const numbersIn = (s) => (String(s).replace(/(\d),(\d)/g, '$1$2').match(/\d+(?:\.\d+)?/g) || []);
const layoutOf = (s) => LAYOUTS.find((l) => cell(s).toLowerCase().startsWith(l.toLowerCase().split(' ')[0])) || '';

/**
 * Checks a parsed script. Returns { ok, problems, words, seconds }.
 * noteBody: the source note's text (numbers in the voiceover must appear in it); '' when there is none.
 */
export function checkScript(s, noteBody = '') {
  const problems = [];
  if (!s.point) problems.push('The **Point:** line is missing.');
  else {
    if (!/\bbecause\b/i.test(s.point)) problems.push('The point must read "X, because Y".');
    if ((s.point.match(/[.!?](\s|$)/g) || []).length > 1) problems.push('The point must be one sentence.');
  }
  if (!s.chain) problems.push('The **Chain:** line is missing.');
  if (s.rows.length < ROWS.min || s.rows.length > ROWS.max) problems.push(`The table has ${s.rows.length} rows; it needs ${ROWS.min} to ${ROWS.max}.`);
  const voice = s.rows.map((r) => r.voice).join(' ');
  const n = words(voice);
  if (s.rows.length && (n < WORDS.min || n > WORDS.max)) problems.push(`The voiceover is ${n} words; it needs ${WORDS.min} to ${WORDS.max}.`);
  s.rows.forEach((r, i) => {
    if (!r.voice) problems.push(`Row ${i + 1} has no voiceover.`);
    if (!layoutOf(r.layout)) problems.push(`Row ${i + 1}'s layout "${r.layout}" must be one of ${LAYOUTS.join(', ')}.`);
    if (/#\w|[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(r.voice)) problems.push(`Row ${i + 1} has a hashtag or emoji in the voiceover.`);
    if (/^\s*[([].*[)\]]\s*$/.test(r.voice) || /\[(pause|cut|b-roll)[^\]]*\]/i.test(r.voice)) problems.push(`Row ${i + 1} has a stage direction in the voiceover.`);
  });
  if (s.rows[0]) {
    if (layoutOf(s.rows[0].layout) !== 'Face') problems.push('Row 1 (the hook) must be Face.');
    if (words(s.rows[0].voice) > HOOK_MAX_WORDS) problems.push(`The hook is ${words(s.rows[0].voice)} words; keep it to ${HOOK_MAX_WORDS}.`);
  }
  const lower = ` ${voice.toLowerCase()} `;
  const hit = BANNED.filter((p) => lower.includes(p));
  if (hit.length) problems.push(`Cut these stock phrases: ${hit.map((p) => `"${p}"`).join(', ')}.`);
  if (noteBody) {
    const have = new Set(numbersIn(noteBody));
    const loose = [...new Set(numbersIn(voice))].filter((x) => !have.has(x) && !(Number(x) <= 10 && !x.includes('.')));
    if (loose.length) problems.push(`These numbers are not in the note: ${loose.join(', ')}. Use the note's numbers or drop them.`);
  }
  return { ok: problems.length === 0, problems, words: n, seconds: Math.round(n / WORDS_PER_SECOND) };
}

/** The follow-up message that asks a model to fix its own draft. */
export const repairPrompt = (problems) => `Your script failed these checks:\n${problems.map((p) => `- ${p}`).join('\n')}\n\nRewrite the whole script so it passes every check. Keep what was good. Reply in the same format, with nothing before or after it.`;

/** The judge's instructions. */
export const JUDGE_SYSTEM = `You judge short video scripts for Kashish Kapoor, who explains business and the economy on camera in 35 to 60 seconds. You get the source note and several drafts written from it. Pick the one Kashish should record.

Score each draft from 1 to 10 on each of:
- point: one clear, limited point, and the whole script serves it
- chain: each line answers the line before and raises the next; no list of facts
- hook: the first line makes a viewer who scrolls past stop
- truth: every claim and number is supported by the note; nothing invented or stretched
- voice: sounds like a sharp person talking, not like an AI or an ad; plain words
- visuals: the layouts and on-screen notes make sense and can be built

Truth counts double. A draft with an invented fact cannot win if any other draft has none.

Reply with JSON only, no other text:
{"scores":[{"draft":1,"point":0,"chain":0,"hook":0,"truth":0,"voice":0,"visuals":0}],"winner":1,"why":"one sentence","fixes":["up to 3 short edits that would make the winner better"]}`;

export function judgePrompt(note, drafts) {
  const src = note ? `Source note, "${note.title}":\n<note>\n${note.body}\n</note>` : 'There is no source note; judge truth by how carefully each draft flags its facts under Checks.';
  const list = drafts.map((d, i) => `<draft n="${i + 1}">\n${d.text}\n</draft>`).join('\n\n');
  return `${src}\n\n${list}\n\nScore every draft and pick the winner.`;
}

const AXES = ['point', 'chain', 'hook', 'truth', 'voice', 'visuals'];
/** Reads the judge's JSON. Falls back to the highest total if the stated winner is out of range. */
export function parseVerdict(text, count) {
  const raw = cleanOut(text).replace(/^```(?:json)?|```$/g, '');
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('The judge did not answer in JSON.');
  let v;
  try { v = JSON.parse(m[0]); } catch { throw new Error('The judge\'s JSON could not be read.'); }
  const scores = Array.from({ length: count }, (_, i) => {
    const s = (Array.isArray(v.scores) ? v.scores : []).find((x) => Number(x?.draft) === i + 1) || {};
    const one = Object.fromEntries(AXES.map((a) => [a, Math.max(0, Math.min(10, Number(s[a]) || 0))]));
    return { ...one, total: AXES.reduce((t, a) => t + one[a] * (a === 'truth' ? 2 : 1), 0) };
  });
  let winner = Number(v.winner) - 1;
  if (!(winner >= 0 && winner < count)) winner = scores.reduce((b, s, i) => (s.total > scores[b].total ? i : b), 0);
  return {
    winner,
    scores,
    why: String(v.why || '').slice(0, 400),
    fixes: (Array.isArray(v.fixes) ? v.fixes : []).map((f) => String(f).slice(0, 300)).slice(0, 3),
  };
}
