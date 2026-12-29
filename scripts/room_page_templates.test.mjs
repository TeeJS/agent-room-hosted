// Tests for the page templates and guides in skill/diagrams/.
// Run: node --test scripts/room_page_templates.test.mjs
//
// Two layers:
//   1. Static checks that need nothing else (no script, no outside URLs, ids resolve,
//      the decision form follows the contract, the kit's files and credit are present).
//   2. Validate both examples with the production HTML page parser.

import "./test_home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.join(HERE, "..", "skill", "diagrams");
const TEMPLATES = ["decision-page", "diagram-starter"];
const read = (name) => fs.readFileSync(path.join(KIT, "templates", `${name}.html`), "utf8");

import * as validator from "./html_page.mjs";

const ids = (html) => [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
const stripComments = (html) => html.replace(/<!--[\s\S]*?-->/g, "");

for (const name of TEMPLATES) {
  test(`${name}: static rules`, () => {
    const html = read(name);
    const live = stripComments(html);
    assert.ok(Buffer.byteLength(html) < 100 * 1024, "stays small");
    assert.match(html, /^<!DOCTYPE html>/i);
    assert.match(html, /<meta name="viewport"/);
    assert.match(html, /prefers-color-scheme: dark/, "has a dark skin");
    assert.match(html, /REPLACE/, "still a template: has REPLACE markers to fill in");
    assert.doesNotMatch(live, /<script/i);
    assert.doesNotMatch(live, /<link\b/i);
    assert.doesNotMatch(live, /<iframe|<object|<embed|<foreignObject/i);
    assert.doesNotMatch(live, /\son[a-z]+\s*=/i, "no event handler attributes");
    assert.doesNotMatch(live, /googleapis|gstatic|@import/i);
    const urls = [...live.matchAll(/https?:\/\/[^\s"')<]+/g)].map((m) => m[0]);
    assert.deepEqual(urls.filter((u) => u !== "http://www.w3.org/2000/svg"), [], "no outside URLs");
    // No <style> element inside the SVG (the room rejects it).
    for (const svg of live.match(/<svg[\s\S]*?<\/svg>/g) || []) assert.doesNotMatch(svg, /<style/i);
    // Every id is unique and every reference resolves.
    const all = ids(live);
    assert.equal(new Set(all).size, all.length, "ids are unique");
    const have = new Set(all);
    for (const m of live.matchAll(/\sfor="([^"]+)"/g)) assert.ok(have.has(m[1]), `label for=${m[1]} resolves`);
    for (const m of live.matchAll(/aria-labelledby="([^"]+)"/g)) for (const id of m[1].split(/\s+/)) assert.ok(have.has(id), `aria-labelledby ${id} resolves`);
    for (const m of live.matchAll(/url\(#([^)]+)\)/g)) assert.ok(have.has(m[1]), `url(#${m[1]}) resolves`);
    for (const m of live.matchAll(/href="#([^"]+)"/g)) assert.ok(have.has(m[1]), `href #${m[1]} resolves`);
    // Diagrams are accessible.
    for (const svg of live.match(/<svg[\s\S]*?<\/svg>/g) || []) {
      assert.match(svg, /viewBox="/);
      assert.match(svg, /role="img"/);
      assert.match(svg, /<title id=/);
      assert.match(svg, /<desc id=/);
    }
  });
}

test("decision-page: form follows the contract", () => {
  const live = stripComments(read("decision-page"));
  const forms = live.match(/<form\b[^>]*>[\s\S]*?<\/form>/g) || [];
  assert.equal(forms.length, 1);
  const form = forms[0];
  assert.match(form, /^<form data-room-decisions>/);
  const fieldsets = form.match(/<fieldset>[\s\S]*?<\/fieldset>/g) || [];
  assert.ok(fieldsets.length >= 2 && fieldsets.length <= 6, "2 to 6 decisions");
  const names = [];
  let sawRadio = false, sawCheckbox = false;
  for (const fs_ of fieldsets) {
    assert.match(fs_, /<legend>[^<]+<\/legend>/, "each decision has a legend");
    const inputs = [...fs_.matchAll(/<input\b([^>]*)>/g)].map((m) => m[1]);
    assert.ok(inputs.length >= 2 && inputs.length <= 12);
    const get = (attrs, key) => (attrs.match(new RegExp(`\\s${key}="([^"]*)"`)) || attrs.match(new RegExp(`^${key}="([^"]*)"`)) || [])[1];
    const name = get(inputs[0], "name"), type = get(inputs[0], "type");
    assert.ok(name && name !== "notes");
    assert.ok(!names.includes(name), "unique names");
    names.push(name);
    const values = new Set();
    for (const attrs of inputs) {
      assert.equal(get(attrs, "name"), name);
      assert.equal(get(attrs, "type"), type);
      assert.match(get(attrs, "value") || "", /^[\w.-]{1,80}$/);
      assert.ok(!values.has(get(attrs, "value")), "distinct values");
      values.add(get(attrs, "value"));
    }
    if (type === "radio") sawRadio = true;
    if (type === "checkbox") sawCheckbox = true;
    // Every input is wrapped in a label with visible text.
    assert.equal((fs_.match(/<label\b[^>]*>[\s\S]*?<\/label>/g) || []).length, inputs.length);
  }
  assert.ok(sawRadio && sawCheckbox, "shows both pick-one and pick-any");
  assert.equal((form.match(/<textarea\b/g) || []).length, 1);
  assert.match(form, /<textarea[^>]*name="notes"/);
  assert.equal((form.match(/<button\b/g) || []).length, 1);
  assert.match(form, /<button type="submit">Review choices<\/button>/);
  // Tab radios stay outside the form; the decisions come before the summary and the detail.
  assert.doesNotMatch(form, /name="tab"/);
  assert.ok(live.indexOf("data-room-decisions") < live.indexOf('id="summary"'));
  assert.ok(live.indexOf('id="summary"') < live.indexOf('id="detail"'));
});

test("decision-page: CSS-only tabs are wired", () => {
  const live = stripComments(read("decision-page"));
  for (const n of [2, 3]) {
    assert.match(live, new RegExp(`<input type="radio" name="tab" id="t${n}"`));
    assert.match(live, new RegExp(`<label for="t${n}">`));
    assert.match(live, new RegExp(`<section id="p${n}">`));
    assert.match(live, new RegExp(`#t${n}:checked ~ \\.panels #p${n}`));
  }
  assert.equal((live.match(/name="tab"[^>]* checked/g) || []).length, 1, "exactly one tab starts open");
});


for (const name of TEMPLATES) {
  test(`${name}: passes the room's page rules`, () => {
    const page = validator.readHtmlPage(Buffer.from(read(name)));
    assert.ok(page.title.length > 0);
    if (name === "diagram-starter") assert.equal(page.decisions, null);
  });
}

test("decision-page: the room reads its decisions and reads them back", () => {
  const page = validator.readHtmlPage(Buffer.from(read("decision-page")));
  const schema = page.decisions;
  assert.equal(schema.questions.length, 3);
  assert.equal(schema.notes, true);
  assert.deepEqual(schema.questions.map((q) => q.multiple), [false, false, true]);
  for (const q of schema.questions) for (const o of q.options) assert.ok(o.label.length > 0);
  const choices = schema.questions.map((q) => [q.options[0].value]);
  const { answer } = validator.reviewChoices(schema, choices, "ship it");
  assert.match(answer, /^1\. REPLACE: first question/);
  assert.match(answer, /Notes — ship it$/);
  assert.equal(answer.split("\n").length, 4);
  // Unanswered decisions are refused.
  assert.throws(() => validator.reviewChoices(schema, [[], [], []], ""), /Choose an answer|Answer/);
});

test("kit: guides, shared rules, credit and license are present", () => {
  const guides = fs.readdirSync(path.join(KIT, "guides")).filter((f) => /^type-.*\.md$/.test(f));
  assert.ok(guides.length >= 50, `expected the full guide set, found ${guides.length}`);
  for (const g of guides) assert.match(fs.readFileSync(path.join(KIT, "guides", g), "utf8"), /^# /m, `${g} has a title`);
  for (const f of ["style-guide.md", "layout-budget.md", "primitives-core.md", "output-spec.md", "primitive-annotation.md", "AUTHORING.md", "README.md"]) {
    assert.ok(fs.existsSync(path.join(KIT, f)), f);
  }
  assert.match(fs.readFileSync(path.join(KIT, "UPSTREAM-LICENSE"), "utf8"), /MIT License/);
  assert.match(fs.readFileSync(path.join(KIT, ".upstream-sha"), "utf8").trim(), /^[0-9a-f]{40}$/);
  const readme = fs.readFileSync(path.join(KIT, "README.md"), "utf8");
  assert.match(readme, /Cathryn Lavery/);
  assert.match(readme, /MIT/);
  // Nothing left-out slipped in.
  for (const gone of ["scripts", "export_png.py", "mcp_server.py", "primitive-icons.md"]) {
    assert.ok(!fs.existsSync(path.join(KIT, gone)), `${gone} must not be copied`);
  }
  assert.ok(!fs.readdirSync(path.join(KIT, "templates")).some((f) => f.startsWith("upstream-")), "no unadapted upstream templates");
});

test("authoring guide: every guide it links exists", () => {
  const text = fs.readFileSync(path.join(KIT, "AUTHORING.md"), "utf8");
  const linked = new Set([...text.matchAll(/`((?:guides\/)?type-[a-z-]+\.md)`/g)].map((m) => m[1]));
  assert.ok(linked.size >= 10);
  for (const file of linked) {
    const p = file.startsWith("guides/") ? file : `guides/${file}`;
    assert.ok(fs.existsSync(path.join(KIT, p)), `${file} exists`);
  }
});

// The finished example is a real page, not a template: no placeholders, and it must pass
// the same rules as the templates.
const EXAMPLE = path.join(KIT, "examples", "decision-review.html");

test("example decision-review: finished, static rules hold", () => {
  const html = fs.readFileSync(EXAMPLE, "utf8");
  const live = stripComments(html);
  assert.doesNotMatch(html, /REPLACE/, "no placeholders left");
  assert.doesNotMatch(live, /<script|<link\b|googleapis|@import|\son[a-z]+\s*=/i);
  const urls = [...live.matchAll(/https?:\/\/[^\s"')<]+/g)].map((m) => m[0]);
  assert.deepEqual(urls.filter((u) => u !== "http://www.w3.org/2000/svg"), []);
  const all = ids(live);
  assert.equal(new Set(all).size, all.length);
  const have = new Set(all);
  for (const m of live.matchAll(/\sfor="([^"]+)"/g)) assert.ok(have.has(m[1]));
  assert.equal((live.match(/<fieldset>/g) || []).length, 3);
  assert.match(live, /<button type="submit">Review choices<\/button>/);
});

test("example decision-review: passes the room's page rules and reads back", () => {
  const page = validator.readHtmlPage(Buffer.from(fs.readFileSync(EXAMPLE)));
  assert.equal(page.decisions.questions.length, 3);
  assert.deepEqual(page.decisions.questions.map((q) => q.multiple), [false, false, true]);
  const { answer } = validator.reviewChoices(page.decisions, page.decisions.questions.map((q) => [q.options[0].value]), "ok");
  assert.match(answer, /Notes — ok$/);
  assert.equal(answer.split("\n").length, 4);
});

test("phones: decision-page and example carry a stacked diagram and do not force a wide one", () => {
  for (const file of [path.join(KIT, "templates", "decision-page.html"), EXAMPLE]) {
    const live = stripComments(fs.readFileSync(file, "utf8"));
    assert.equal((live.match(/<svg class="wide"/g) || []).length, 1, `${file}: one wide diagram`);
    assert.equal((live.match(/<svg class="narrow"/g) || []).length, 1, `${file}: one narrow diagram`);
    assert.match(live, /\.diagram \.narrow \{ display: none; \}/);
    assert.match(live, /@media \(max-width: 640px\) \{ \.diagram \.wide \{ display: none; \}/);
    assert.doesNotMatch(live, /\.diagram svg \{[^}]*min-width/, "no forced minimum width on the diagram");
    const narrow = live.match(/<svg class="narrow"[\s\S]*?<\/svg>/)[0];
    const vb = narrow.match(/viewBox="0 0 (\d+) (\d+)"/);
    assert.ok(Number(vb[1]) <= 360, "stacked diagram is phone-wide, so text is not scaled down");
    assert.match(narrow, /<title id="dgn-title">/);
  }
});

test("Other accepts a written answer for single and multiple choices", () => {
  const source = '<form data-room-decisions><fieldset><legend>When?</legend>' +
    '<label><input type="radio" name="when" value="today">Today</label>' +
    '<label><input type="radio" name="when" value="later">Other</label></fieldset>' +
    '<fieldset><legend>How?</legend><label><input type="checkbox" name="how" value="walk">Walk</label>' +
    '</fieldset><button type="submit">Review choices</button></form>';
  const {html, decisions} = validator.readHtmlPage(Buffer.from(source));
  assert.deepEqual(decisions.questions.map(q => q.options.length), [2, 2]);
  assert.equal((html.match(/data-room-needs-note/g) || []).length, 2);
  assert.match(html, /<textarea name="notes"/);
  const choices = [["later"], ["walk", ":other"]];
  for (const selected of [choices, [["today"], [":other"]], [["later"], ["walk"]]]) {
    assert.throws(() => validator.reviewChoices(decisions, selected, "   "), /Add a note/);
  }
  assert.deepEqual(validator.reviewChoices(decisions, choices, "Take the train tomorrow.").items, [
    {question:"When?", answer:"Other"},
    {question:"How?", answer:"Walk, Other — see notes"},
    {question:"Notes", answer:"Take the train tomorrow."}
  ]);
  assert.equal(validator.reviewChoices(decisions, [["today"], ["walk"]], "").items.length, 2);
});

test("plans show the chart before the first question on desktop and phone", () => {
  for (const html of [read("decision-page"), fs.readFileSync(EXAMPLE, "utf8")]) {
    const live = stripComments(html);
    const beforeForm = live.slice(live.indexOf("<main>"), live.indexOf("<form"));
    assert.match(beforeForm, /<svg class="wide"/);
    assert.match(beforeForm, /<svg class="narrow"/);
    assert.doesNotMatch(beforeForm, /<details|class="panels"|class="tabs"/);
  }
});
