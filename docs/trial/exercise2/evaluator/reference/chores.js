#!/usr/bin/env node
// Reference solution for the evaluator only. Do not give to the agents.
'use strict';
const ANCHOR = Date.UTC(2026, 2, 2); // Monday Mar 2 2026 = week 0
const HOLIDAYS = ['2026-04-05','2026-05-25','2026-07-04','2026-09-07','2026-11-26','2026-12-25'];
const OVERRIDES = { '2026-04-13': { Trash: 'Mom' } };
const DAY = 86400000;
function fail(m) { console.error('error: ' + m); process.exit(2); }
function parse(s) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); if (!m) fail('cannot read date "' + s + '" (use YYYY-MM-DD)');
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]); if (new Date(t).getUTCMonth() !== +m[2] - 1) fail('not a real date "' + s + '"'); return t; }
function monday(t) { const dow = (new Date(t).getUTCDay() + 6) % 7; return t - dow * DAY; }
const iso = t => new Date(t).toISOString().slice(0, 10);
const args = process.argv.slice(2); let date = null, person = null, json = false;
for (let i = 0; i < args.length; i++) { if (args[i] === '--json') json = true; else if (args[i] === '--person') person = args[++i]; else date = args[i]; }
const mon = monday(parse(date)); const idx = Math.round((mon - ANCHOR) / (7 * DAY));
const holiday = HOLIDAYS.some(h => { const t = parse(h); return t >= mon && t < mon + 7 * DAY; });
const ev = idx % 2 === 0;
const w = { Trash: holiday ? 'Mom' : 'Dad', Bathrooms: ev ? 'Ava' : 'Ben', Vacuum: ev ? 'Ben' : 'Ava', Laundry: 'Mom' };
if (ev) w['Deep clean'] = 'Everyone';
Object.assign(w, OVERRIDES[iso(mon)] || {});
if (person) { if (!['Mom','Dad','Ava','Ben'].includes(person)) fail('unknown person "' + person + '"');
  const l = Object.keys(w).filter(c => w[c] === person || w[c] === 'Everyone'); console.log(JSON.stringify(l)); }
else console.log(json ? JSON.stringify(w) : Object.entries(w).map(([c, p]) => c + ': ' + p).join('\n'));
