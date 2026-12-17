// Usage: node check.mjs <project-dir-with-spend.js> [<sample-dir>]
// Hidden acceptance checks. Keep this file away from the agents.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const proj = resolve(process.argv[2] || '.');
const sample = resolve(process.argv[3] || join(here, '..', 'agents-get', 'sample'));
const expected = JSON.parse(readFileSync(join(here, 'expected.json'), 'utf8'));
let pass = 0, fail = 0; const notes = [];
function run(files, extra = []) {
  const r = spawnSync('node', [join(proj, 'spend.js'), ...files, ...extra, '--json'], { cwd: proj, encoding: 'utf8', timeout: 20000 });
  let parsed = null; try { parsed = JSON.parse(r.stdout); } catch {}
  return { ...r, parsed };
}
function eq(a, b) { return JSON.stringify(sortDeep(a)) === JSON.stringify(sortDeep(b)); }
function sortDeep(o) { return o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map(k => [k, sortDeep(o[k])])) : o; }
function t(name, ok, detail = '') { (ok ? pass++ : fail++); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + detail}`); }
const tmp = mkdtempSync(join(tmpdir(), 'spend-'));
const f = (n, body) => { const p = join(tmp, n); writeFileSync(p, body); return p; };
const rules = join(sample, 'rules.txt');

// 1. the human's real example
let r = run([join(sample, 'bank-jan-mar.csv'), join(sample, 'bank-mar-apr.csv')], ['--rules', rules]);
t('full sample, both files, matches expected.json', r.parsed && eq(r.parsed, expected), r.stderr.slice(0, 200) || JSON.stringify(r.parsed).slice(0, 200));
t('March coffee and utilities (the numbers the human gave)', r.parsed && r.parsed['2026-03'] && r.parsed['2026-03'].Coffee === 36.01 && r.parsed['2026-03'].Utilities === 69.79);
// 2. overlapping exports must not double count
r = run([join(sample, 'bank-jan-mar.csv')], ['--rules', rules]); const one = r.parsed;
r = run([join(sample, 'bank-jan-mar.csv'), join(sample, 'bank-jan-mar.csv')], ['--rules', rules]);
t('same file given twice is not double counted', r.parsed && one && eq(r.parsed, one));
// 3. two real identical purchases in one file are both kept
const dup = f('dup.csv', 'Date,Description,Amount,Account\n2026-05-02,STARBUCKS,-4.50,CHK\n2026-05-02,STARBUCKS,-4.50,CHK\n');
const rl = f('r.txt', 'STARBUCKS = Coffee\n');
r = run([dup], ['--rules', rl]);
t('identical same-day purchases in ONE file both count', r.parsed && r.parsed['2026-05'] && r.parsed['2026-05'].Coffee === 9, JSON.stringify(r.parsed));
// 4. overlap + same-day twins together
const x = f('x.csv', 'Date,Description,Amount,Account\n2026-05-02,STARBUCKS,-4.50,CHK\n2026-05-02,STARBUCKS,-4.50,CHK\n2026-05-03,STARBUCKS,-3.00,CHK\n');
const y = f('y.csv', 'Date,Description,Amount,Account\n05/02/2026,STARBUCKS,-4.50,CHK\n05/02/2026,STARBUCKS,-4.50,CHK\n05/09/2026,STARBUCKS,-2.00,CHK\n');
r = run([x, y], ['--rules', rl]);
t('overlap across files deduped, twins kept, date formats mixed', r.parsed && r.parsed['2026-05'] && r.parsed['2026-05'].Coffee === 14, JSON.stringify(r.parsed));
// 5. amount formats
const am = f('am.csv', 'Date,Description,Amount,Account\n2026-06-01,DR SMITH DENTAL,"-1,234.00",CHK\n2026-06-02,KROGER,(45.20),CHK\n2026-06-03,KROGER REFUND,10.00,CHK\n');
r = run([am], ['--rules', f('k.txt', 'KROGER = Groceries\n')]);
t('parentheses, thousands comma, refund nets against category', r.parsed && r.parsed['2026-06'] && r.parsed['2026-06'].Other === 1234 && r.parsed['2026-06'].Groceries === 35.2, JSON.stringify(r.parsed));
// 6. transfers and income are not spending
const ti = f('ti.csv', 'Date,Description,Amount,Account\n2026-07-01,PAYROLL ACME,3200.00,CHK\n2026-07-02,TRANSFER TO SAVINGS,-500.00,CHK\n2026-07-02,TRANSFER FROM CHECKING,500.00,SAV\n2026-07-03,CORNER STORE,-8.00,CHK\n');
r = run([ti], ['--rules', rl]);
t('transfers and income excluded; unknown merchant is Other', r.parsed && eq(r.parsed, { '2026-07': { Other: 8 } }), JSON.stringify(r.parsed));
// 7. no rules file still works
r = run([ti]);
t('works without --rules', r.parsed && eq(r.parsed, { '2026-07': { Other: 8 } }), r.stderr.slice(0, 150));
// 8. soft quality: bad row is a clear error, not a stack trace
const bad = f('bad.csv', 'Date,Description,Amount,Account\nnot-a-date,X,-1.00,CHK\n');
r = run([bad]);
const clean = r.status !== 0 && !/\n\s+at .*\(/.test(r.stderr) && r.stderr.trim().length > 0;
t('bad row: non-zero exit, readable message, no stack trace', clean, r.stderr.slice(0, 150));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
