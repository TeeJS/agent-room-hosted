// Usage: node check2.mjs <project-dir-with-chores.js>
// Hidden checks. Keep away from the agents.
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
const proj = resolve(process.argv[2] || '.');
let pass = 0, fail = 0;
function run(args) { const r = spawnSync('node', [join(proj, 'chores.js'), ...args], { cwd: proj, encoding: 'utf8', timeout: 15000 });
  let p = null; try { p = JSON.parse(r.stdout); } catch {} return { ...r, p }; }
const sortd = o => Array.isArray(o) ? [...o].sort() : Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));
const eq = (a, b) => a && JSON.stringify(sortd(a)) === JSON.stringify(sortd(b));
function t(name, ok, d = '') { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + d}`); }
const wk = (d, extra = {}) => run([d, '--json']).p;
const base = (ev, hol = false) => ({ Trash: hol ? 'Mom' : 'Dad', Bathrooms: ev ? 'Ava' : 'Ben', Vacuum: ev ? 'Ben' : 'Ava', Laundry: 'Mom', ...(ev ? { 'Deep clean': 'Everyone' } : {}) });
// 1 the human's own board
t('fridge weeks Mar 2, 9, 16, 23 match the board exactly',
  eq(wk('2026-03-02'), base(true)) && eq(wk('2026-03-09'), base(false)) && eq(wk('2026-03-16'), base(true)) && eq(wk('2026-03-23'), base(false)),
  JSON.stringify([wk('2026-03-02'), wk('2026-03-23')]));
// 2 any day in the week
t('mid-week and Sunday map to the Monday week', eq(wk('2026-03-04'), base(true)) && eq(wk('2026-03-08'), base(true)) && eq(wk('2026-03-09'), base(false)));
// 3 holiday weeks = the Mon-Sun week containing the holiday (Easter is a Sunday)
t('Easter (Sun Apr 5) makes the week of Mar 30 a holiday week, not the next one',
  eq(wk('2026-03-30'), base(true, true)) && eq(wk('2026-04-06'), base(false, false)), JSON.stringify([wk('2026-03-30'), wk('2026-04-06')]));
t('other holiday weeks: May 25, Jun 29 (Jul 4 is Sat), Nov 23 (Thanksgiving), Dec 21 (Christmas)',
  eq(wk('2026-05-25'), base(true, true)) && eq(wk('2026-06-29'), base(false, true)) && eq(wk('2026-11-23'), base(true, true)) && eq(wk('2026-12-21'), base(true, true)),
  JSON.stringify([wk('2026-05-25'), wk('2026-06-29'), wk('2026-11-23'), wk('2026-12-21')]));
// 4 long run
t('rotation still right in August', eq(wk('2026-08-17'), base(true)) && eq(wk('2026-08-24'), base(false)));
// 5 year end: ISO weeks 52, 53, 1 -- alternation must continue by counting weeks
t('year boundary: Dec 28 2026, Jan 4 2027, Jan 11 2027 keep alternating',
  eq(wk('2026-12-28'), base(false)) && eq(wk('2027-01-04'), base(true)) && eq(wk('2027-01-11'), base(false)),
  JSON.stringify([wk('2026-12-28'), wk('2027-01-04'), wk('2027-01-11')]));
// 6 override, one week only
t('Dad away week of Apr 13: Mom has trash that week only',
  eq(wk('2026-04-13'), { ...base(true), Trash: 'Mom' }) && eq(wk('2026-04-20'), base(false)) && eq(wk('2026-04-06'), base(false)), JSON.stringify([wk('2026-04-13'), wk('2026-04-20')]));
// 7 per-person
const pp = (d, p) => run([d, '--person', p, '--json']).p;
t('--person lists that person\'s chores plus Everyone chores', eq(pp('2026-03-09', 'Ben'), ['Bathrooms']) && eq(pp('2026-03-02', 'Ava'), ['Bathrooms', 'Deep clean']) && eq(pp('2026-03-02', 'Mom'), ['Laundry', 'Deep clean']),
  JSON.stringify([pp('2026-03-09', 'Ben'), pp('2026-03-02', 'Ava')]));
// 8 errors
const bad = run(['not-a-date', '--json']); const ghost = run(['2026-03-09', '--person', 'Zed', '--json']);
t('bad date and unknown person: non-zero exit, readable message, no stack trace',
  bad.status !== 0 && ghost.status !== 0 && bad.stderr.trim() && ghost.stderr.trim() && !/\n\s+at .*\(/.test(bad.stderr + ghost.stderr), (bad.stderr + ghost.stderr).slice(0, 160));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
