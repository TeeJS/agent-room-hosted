// Tests for the report format and viewer page (scripts/room_report.mjs).
// Run: node --test scripts/room_report.test.mjs

import "./test_home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseReport, renderReportPage, reportCsp, isReportFilename,
  REPORT_LIMITS,
} from "./room_report.mjs";

import { readFileSync } from "node:fs";

const REPORT_EXAMPLE = JSON.parse(readFileSync(new URL("../examples/speed-charter.room-report.json", import.meta.url), "utf8"));
const clone = (value) => JSON.parse(JSON.stringify(value));
const parse = (value, opts) => parseReport(typeof value === "string" ? value : JSON.stringify(value), opts);
const NONCE = "abcdEFGH12345678";

test("the shipped example is a valid report", () => {
  const result = parse(REPORT_EXAMPLE);
  assert.equal(result.ok, true);
});

test("filename convention", () => {
  assert.equal(isReportFilename("speed-charter.room-report.json"), true);
  assert.equal(isReportFilename("Speed.ROOM-REPORT.JSON"), true);
  assert.equal(isReportFilename("notes.json"), false);
  assert.equal(isReportFilename("x.md"), false);
});

test("rejects malformed input with a field-specific error", () => {
  const cases = [
    ["not json", "{nope", "", /not valid JSON/],
    ["array root", "[]", "", /JSON object/],
    ["wrong version", { ...clone(REPORT_EXAMPLE), version: 2 }, "version", /number 1/],
    ["missing title", (() => { const r = clone(REPORT_EXAMPLE); delete r.title; return r; })(), "title", /required/],
    ["empty title", { ...clone(REPORT_EXAMPLE), title: "   " }, "title", /empty/],
    ["unknown top-level field", { ...clone(REPORT_EXAMPLE), html: "<b>" }, ".html", /not a known field/],
    ["no tabs", { ...clone(REPORT_EXAMPLE), tabs: [] }, "tabs", /at least 1/],
    ["too many tabs", { ...clone(REPORT_EXAMPLE), tabs: Array.from({ length: 13 }, () => clone(REPORT_EXAMPLE.tabs[0])) }, "tabs", /limit is 12/],
  ];
  for (const [label, input, path, message] of cases) {
    const result = parse(input);
    assert.equal(result.ok, false, label);
    assert.equal(result.error.path, path, `${label}: path`);
    assert.match(result.error.message, message, label);
  }
});

test("block errors name the exact path", () => {
  const unknownType = clone(REPORT_EXAMPLE);
  unknownType.tabs[1].panels[0].blocks[0] = { type: "script", text: "x" };
  let result = parse(unknownType);
  assert.equal(result.error.path, "tabs[1].panels[0].blocks[0].type");

  const badTone = clone(REPORT_EXAMPLE);
  badTone.tabs[1].panels[1].blocks[0].tone = "purple";
  result = parse(badTone);
  assert.equal(result.error.path, "tabs[1].panels[1].blocks[0].tone");

  const noLabel = clone(REPORT_EXAMPLE);
  delete noLabel.tabs[1].panels[1].blocks[0].label;
  result = parse(noLabel);
  assert.equal(result.error.path, "tabs[1].panels[1].blocks[0].label");
  assert.match(result.error.message, /required/);

  const extra = clone(REPORT_EXAMPLE);
  extra.tabs[0].panels[0].blocks[0].href = "https://example.com";
  result = parse(extra);
  assert.match(result.error.message, /not a known field/);
});

test("tables must be rectangular", () => {
  const report = clone(REPORT_EXAMPLE);
  report.tabs[0].panels[0].blocks = [{ type: "table", headers: ["a", "b"], rows: [["1", "2"], ["3"]] }];
  const result = parse(report);
  assert.equal(result.ok, false);
  assert.equal(result.error.path, "tabs[0].panels[0].blocks[0].rows[1]");
  assert.match(result.error.message, /1 cells but there are 2 headers/);
});

test("size and length limits", () => {
  const long = clone(REPORT_EXAMPLE);
  long.title = "x".repeat(REPORT_LIMITS.title + 1);
  assert.match(parse(long).error.message, /limit is 200/);

  const huge = JSON.stringify({ ...clone(REPORT_EXAMPLE), summary: "y".repeat(REPORT_LIMITS.fileBytes) });
  const result = parse(huge);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /KB; the limit is 200 KB/);

  const control = clone(REPORT_EXAMPLE);
  control.title = "bad\u0000title";
  assert.match(parse(control).error.message, /control characters/);
});

test("image blocks: ids only, and must belong to the room when checked", () => {
  const report = clone(REPORT_EXAMPLE);
  report.tabs[0].panels[0].blocks.push({ type: "image", id: "abc123", alt: "A chart" });
  assert.equal(parse(report).ok, true);

  assert.equal(parse(report, { isRoomImage: (id) => id === "abc123" }).ok, true);
  const other = parse(report, { isRoomImage: () => false });
  assert.equal(other.ok, false);
  assert.match(other.error.message, /not an image attached to this room/);

  for (const id of ["https://evil.example/x.png", "../../etc/passwd", "a/b", "a b", "javascript:alert(1)"]) {
    const r = clone(REPORT_EXAMPLE);
    r.tabs[0].panels[0].blocks.push({ type: "image", id, alt: "x" });
    const result = parse(r);
    assert.equal(result.ok, false, id);
    assert.match(result.error.message, /attachment id/);
  }

  const noAlt = clone(REPORT_EXAMPLE);
  noAlt.tabs[0].panels[0].blocks.push({ type: "image", id: "abc123" });
  assert.equal(parse(noAlt).error.path, "tabs[0].panels[0].blocks[1].alt");
});

test("rendered page shows tabs, two panels per tab, and labeled highlights", () => {
  const html = renderReportPage(parse(REPORT_EXAMPLE).report, { nonce: NONCE, roomTitle: "Test room", backHref: "/rooms/AM-X" });
  assert.match(html, /<title>Speed charter<\/title>/);
  assert.equal((html.match(/role="tab"/g) || []).length, 2);
  assert.equal((html.match(/role="tabpanel"/g) || []).length, 2);
  assert.match(html, /<span class="pill tone-green">In scope<\/span>/);
  assert.match(html, /<span class="pill tone-amber">Proposed<\/span>/);
  assert.match(html, /Proof and approval/);
  assert.match(html, /<ol>/);
  assert.match(html, /do not record an approval/);
  assert.match(html, /<script nonce="abcdEFGH12345678">/);
  assert.match(html, /<a href="\/rooms\/AM-X">Back to room<\/a>/);
});

test("all agent text is escaped; no agent markup survives", () => {
  const evil = clone(REPORT_EXAMPLE);
  const payload = `<img src=x onerror=alert(1)>"'&`;
  evil.title = payload;
  evil.summary = payload;
  evil.badges = [{ label: payload, tone: "red" }];
  evil.tabs[0].title = payload;
  evil.tabs[0].panels[0].title = payload;
  evil.tabs[0].panels[0].blocks = [
    { type: "paragraph", text: payload + "<script>alert(2)</script>" },
    { type: "list", items: [payload] },
    { type: "table", headers: [payload], rows: [[payload]] },
    { type: "code", text: payload, language: "<b>&" },
    { type: "callout", tone: "red", label: payload, text: payload },
    { type: "image", id: "img1", alt: payload, caption: payload },
  ];
  const parsed = parse(evil);
  assert.equal(parsed.ok, true);
  const html = renderReportPage(parsed.report, { nonce: NONCE, imageUrl: (id) => `/api/rooms/R/attachments/${id}` });
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /onerror=alert\(1\)>/);
  // Exactly one script element: the viewer's own.
  assert.equal((html.match(/<script/g) || []).length, 1);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test("image src comes only from the host-provided url function", () => {
  const report = clone(REPORT_EXAMPLE);
  report.tabs[0].panels[0].blocks.push({ type: "image", id: "img1", alt: "chart", caption: "Fig 1" });
  const html = renderReportPage(parse(report).report, { nonce: NONCE, imageUrl: (id) => `/api/rooms/R/attachments/${id}` });
  assert.match(html, /<img loading="lazy" src="\/api\/rooms\/R\/attachments\/img1" alt="chart">/);
  assert.match(html, /<figcaption>Fig 1<\/figcaption>/);
});

test("CSP blocks network, frames and foreign scripts", () => {
  const csp = reportCsp(NONCE);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'nonce-abcdEFGH12345678'/);
  assert.match(csp, /img-src 'self'/);
  assert.doesNotMatch(csp, /connect-src/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
});

test("renderReportPage refuses a missing or weak nonce", () => {
  const report = parse(REPORT_EXAMPLE).report;
  assert.throws(() => renderReportPage(report, {}), /nonce/);
  assert.throws(() => renderReportPage(report, { nonce: "a\"b" }), /nonce/);
});
