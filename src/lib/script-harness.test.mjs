import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, checkScript, cleanOut, parseVerdict, judgePrompt, repairPrompt, FORMAT, BANNED } from './script-harness.mjs';

import { NOTE, GOOD } from './script-fixture.mjs';

test('a good script parses and passes', () => {
  const s = parseScript(`Sure! Here is the script.\n\n${GOOD}`);
  assert.match(s.point, /^Foxconn is climbing/);
  assert.equal(s.rows.length, 6);
  assert.equal(s.rows[3].layout, 'Full graphic');
  assert.deepEqual(s.leftOut, ["Foxconn's EV plans"]);
  const c = checkScript(s, NOTE);
  assert.deepEqual(c.problems, []);
  assert.ok(c.ok);
  assert.ok(c.words >= 80 && c.words <= 170, String(c.words));
  assert.ok(!s.text.startsWith('Sure'), 'preamble is cut');
});

test('cleanOut drops reasoning and code fences', () => {
  assert.equal(cleanOut('<think>hmm</think>\n```markdown\n**Point:** x\n```'), '**Point:** x');
});

test('the checks name each problem', () => {
  const bad = GOOD
    .replace('far more than phones', 'more')
    .replace(', because AI servers pay more', ' and AI servers pay more')
    .replace('rose 170% in a year', 'rose 250% in a year')
    .replace('| Face | Kashish |\n| 2', '| Split | Kashish |\n| 2')
    .replace('That is why', "Let's dive in. That is why")
    .replace('| 3 | So Foxconn went looking for something harder to copy, and it found AI servers. | Face |', '| 3 | So Foxconn went looking #AI | Banner |');
  const c = checkScript(parseScript(bad), NOTE);
  const all = c.problems.join('\n');
  assert.match(all, /because Y/);
  assert.match(all, /not in the note: 250/);
  assert.match(all, /Row 1 \(the hook\) must be Face/);
  assert.match(all, /"let's dive in"/);
  assert.match(all, /hashtag/);
  assert.match(all, /Row 3's layout "Banner"/);
  assert.equal(c.ok, false);
});

test('length, rows and missing parts are checked', () => {
  const c = checkScript(parseScript('Hello'), '');
  assert.match(c.problems.join('\n'), /Point:\*\* line is missing/);
  assert.match(c.problems.join('\n'), /Chain:\*\* line is missing/);
  assert.match(c.problems.join('\n'), /0 rows/);
  const long = GOOD.replace('The lesson is simple.', `${'very '.repeat(120)}simple.`);
  assert.match(checkScript(parseScript(long), NOTE).problems.join('\n'), /words; it needs 80 to 170/);
  // Without a note, numbers aren't checked against it.
  assert.ok(checkScript(parseScript(GOOD.replace('170%', '999%')), '').ok);
});

test('the format and repair prompts carry the rules', () => {
  assert.match(FORMAT, /Row 1 is Face/);
  for (const p of BANNED.slice(0, 3)) assert.ok(FORMAT.includes(p));
  assert.match(repairPrompt(['A', 'B']), /- A\n- B/);
  assert.match(judgePrompt({ title: 'T', body: 'B' }, [{ text: 'one' }, { text: 'two' }]), /<draft n="2">\ntwo/);
});

test('the verdict is read, clamped, and falls back to the best total', () => {
  const v = parseVerdict('```json\n{"scores":[{"draft":1,"point":7,"chain":7,"hook":7,"truth":9,"voice":7,"visuals":7},{"draft":2,"point":9,"chain":9,"hook":9,"truth":4,"voice":9,"visuals":12}],"winner":1,"why":"Truer.","fixes":["Shorter hook"]}\n```', 2);
  assert.equal(v.winner, 0);
  assert.equal(v.scores[1].visuals, 10, 'clamped');
  assert.equal(v.scores[0].total, 7 * 5 + 9 * 2);
  assert.deepEqual(v.fixes, ['Shorter hook']);
  assert.equal(parseVerdict('{"scores":[{"draft":1,"truth":2},{"draft":2,"truth":9}],"winner":7}', 2).winner, 1);
  assert.throws(() => parseVerdict('no json', 2), /JSON/);
});
