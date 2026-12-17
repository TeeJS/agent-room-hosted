#!/usr/bin/env node
// Reference solution for the evaluator only. Do not give to the agents.
'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
let rulesPath = null, json = false; const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--rules') rulesPath = args[++i];
  else if (args[i] === '--json') json = true;
  else files.push(args[i]);
}
function fail(msg) { console.error('error: ' + msg); process.exit(2); }
if (!files.length) fail('usage: spend.js <bank.csv>... [--rules rules.txt] [--json]');
const rules = rulesPath ? fs.readFileSync(rulesPath, 'utf8').split(/\r?\n/)
  .filter(l => l.trim() && !l.trim().startsWith('#') && l.includes('='))
  .map(l => { const i = l.lastIndexOf('='); return [l.slice(0, i).trim().toUpperCase(), l.slice(i + 1).trim()]; }) : [];
function splitCsv(line) { const out = []; let cur = '', q = false;
  for (const ch of line) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch; }
  out.push(cur); return out; }
function amount(s, where) { s = s.trim(); let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[$,\s]/g, ''); const n = Number(s);
  if (s === '' || Number.isNaN(n)) fail(`${where}: cannot read amount "${s}"`);
  return neg ? -Math.abs(n) : n; }
function date(s, where) { s = s.trim(); let m;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s))) return `${m[3]}-${m[1]}-${m[2]}`;
  fail(`${where}: cannot read date "${s}"`); }
// per-file multiset of rows; across files take max count per distinct row
const best = new Map();
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(l => l.trim());
  const counts = new Map();
  lines.slice(1).forEach((l, i) => {
    const c = splitCsv(l); const where = `${f}:${i + 2}`;
    if (c.length < 3) fail(`${where}: expected at least 3 columns`);
    const day = date(c[0], where); const rec = { month: day.slice(0, 7), desc: c[1].trim(), amt: amount(c[2], where) };
    const key = `${day}|${rec.desc}|${rec.amt}|${(c[3] || '').trim()}`;
    const e = counts.get(key) || { rec, n: 0 }; e.n++; counts.set(key, e);
  });
  for (const [k, e] of counts) { const b = best.get(k); if (!b || e.n > b.n) best.set(k, e); }
}
const out = {};
for (const { rec, n } of best.values()) {
  const up = rec.desc.toUpperCase();
  if (up.startsWith('TRANSFER')) continue;
  const hit = rules.find(([k]) => up.includes(k));
  if (rec.amt > 0 && !hit) continue; // income
  const cat = hit ? hit[1] : 'Other';
  out[rec.month] = out[rec.month] || {};
  out[rec.month][cat] = Math.round(((out[rec.month][cat] || 0) - rec.amt * n) * 100) / 100;
}
const sorted = Object.fromEntries(Object.keys(out).sort().map(k => [k, out[k]]));
if (json) console.log(JSON.stringify(sorted, null, 1));
else for (const m of Object.keys(sorted)) { console.log(m);
  for (const [c, v] of Object.entries(sorted[m])) console.log(`  ${c.padEnd(16)} ${v.toFixed(2).padStart(10)}`); }
