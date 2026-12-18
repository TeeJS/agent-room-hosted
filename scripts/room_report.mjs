// Agent Room report format v1: validation and the room-hosted viewer page.
//
// An agent attaches one UTF-8 JSON file (conventionally NAME.room-report.json).
// Agents supply content only: title, tabs, panels and typed blocks. Agent Room owns
// every pixel of layout, styling and behavior. No agent-supplied markup, script, style,
// link or URL is ever emitted: every string is HTML-escaped and images are referenced by
// room attachment id only.
//
// Public API
//   REPORT_SUFFIX                      ".room-report.json"
//   REPORT_LIMITS                      the numeric limits (also used in error text)
//   isReportFilename(name)             true for NAME.room-report.json
//   parseReport(text, opts)            -> { ok: true, report } | { ok: false, error: { path, message } }
//   renderReportPage(report, opts)     -> complete HTML document string
//   reportCsp(nonce)                   -> Content-Security-Policy header value for that page
//
// opts for parseReport:
//   isRoomImage(id) -> boolean   optional; when given, every image block must reference an
//                                image attachment of the same room (rejects other rooms' ids,
//                                missing ids and non-image attachments).
// opts for renderReportPage:
//   nonce       required; the per-response nonce used in reportCsp()
//   imageUrl(id) -> string       required when the report has images; returns the same-origin
//                                URL of the room attachment
//   roomTitle   optional; shown in the top bar
//   backHref    optional; same-origin link for "Back to room" (default none)

export const REPORT_SUFFIX = ".room-report.json";

export const REPORT_LIMITS = {
  fileBytes: 200 * 1024,
  title: 200,
  summary: 2000,
  badges: 8,
  badgeLabel: 40,
  tabs: 12,
  tabTitle: 60,
  panelsPerTab: 12,
  panelTitle: 100,
  blocksPerPanel: 30,
  text: 5000,
  listItems: 50,
  listItem: 1000,
  tableColumns: 12,
  tableRows: 100,
  tableCell: 500,
  code: 10000,
  language: 30,
  calloutLabel: 40,
  alt: 300,
  caption: 300,
  imageId: 64,
};

export const TONES = ["green", "amber", "red", "blue", "gray"];
const BLOCK_TYPES = ["paragraph", "list", "table", "code", "callout", "image"];

export const isReportFilename = (name) => typeof name === "string" && name.toLowerCase().endsWith(REPORT_SUFFIX);

const fail = (path, message) => ({ ok: false, error: { path, message } });
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const L = REPORT_LIMITS;

class Invalid extends Error {
  constructor(path, message) { super(message); this.path = path; }
}
const bad = (path, message) => { throw new Invalid(path, message); };

function str(value, path, max, { required = true, allowEmpty = false } = {}) {
  if (value === undefined || value === null) {
    if (required) bad(path, "is required");
    return undefined;
  }
  if (typeof value !== "string") bad(path, "must be a string");
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) bad(path, "must not be empty");
  if (value.length > max) bad(path, `is ${value.length} characters; the limit is ${max}`);
  // Control characters other than tab/newline have no place in report text.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) bad(path, "contains control characters");
  return value;
}

function exactKeys(obj, path, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) bad(`${path}.${key}`, `is not a known field (allowed here: ${allowed.join(", ")})`);
  }
}

function arr(value, path, { min, max }) {
  if (!Array.isArray(value)) bad(path, "must be a list");
  if (value.length < min) bad(path, `needs at least ${min} item${min === 1 ? "" : "s"}`);
  if (value.length > max) bad(path, `has ${value.length} items; the limit is ${max}`);
  return value;
}

function tone(value, path, { required }) {
  if (value === undefined || value === null) {
    if (required) bad(path, `is required (one of: ${TONES.join(", ")})`);
    return undefined;
  }
  if (!TONES.includes(value)) bad(path, `must be one of: ${TONES.join(", ")}`);
  return value;
}

function checkBlock(block, path, opts) {
  if (!isObj(block)) bad(path, "must be an object with a type");
  const type = block.type;
  if (!BLOCK_TYPES.includes(type)) bad(`${path}.type`, `must be one of: ${BLOCK_TYPES.join(", ")}`);
  switch (type) {
    case "paragraph":
      exactKeys(block, path, ["type", "text"]);
      str(block.text, `${path}.text`, L.text);
      break;
    case "list": {
      exactKeys(block, path, ["type", "items", "ordered"]);
      arr(block.items, `${path}.items`, { min: 1, max: L.listItems }).forEach((item, i) => str(item, `${path}.items[${i}]`, L.listItem));
      if (block.ordered !== undefined && typeof block.ordered !== "boolean") bad(`${path}.ordered`, "must be true or false");
      break;
    }
    case "table": {
      exactKeys(block, path, ["type", "headers", "rows"]);
      const headers = arr(block.headers, `${path}.headers`, { min: 1, max: L.tableColumns });
      headers.forEach((h, i) => str(h, `${path}.headers[${i}]`, L.tableCell));
      arr(block.rows, `${path}.rows`, { min: 0, max: L.tableRows }).forEach((row, r) => {
        const cells = arr(row, `${path}.rows[${r}]`, { min: 1, max: L.tableColumns });
        if (cells.length !== headers.length) bad(`${path}.rows[${r}]`, `has ${cells.length} cells but there are ${headers.length} headers`);
        cells.forEach((cell, c) => str(cell, `${path}.rows[${r}][${c}]`, L.tableCell, { allowEmpty: true }));
      });
      break;
    }
    case "code":
      exactKeys(block, path, ["type", "text", "language"]);
      str(block.text, `${path}.text`, L.code);
      str(block.language, `${path}.language`, L.language, { required: false });
      break;
    case "callout":
      exactKeys(block, path, ["type", "tone", "label", "text"]);
      tone(block.tone, `${path}.tone`, { required: true });
      // The label is mandatory: color never carries meaning alone.
      str(block.label, `${path}.label`, L.calloutLabel);
      str(block.text, `${path}.text`, L.text);
      break;
    case "image": {
      exactKeys(block, path, ["type", "id", "alt", "caption"]);
      const id = str(block.id, `${path}.id`, L.imageId);
      if (!/^[A-Za-z0-9_-]+$/.test(id)) bad(`${path}.id`, "must be a room attachment id (letters, digits, - and _ only), not a URL or path");
      str(block.alt, `${path}.alt`, L.alt);
      str(block.caption, `${path}.caption`, L.caption, { required: false });
      if (typeof opts.isRoomImage === "function" && !opts.isRoomImage(id)) {
        bad(`${path}.id`, `'${id}' is not an image attached to this room; upload it to the same room first`);
      }
      break;
    }
  }
}

export function parseReport(text, opts = {}) {
  try {
    if (typeof text !== "string") bad("", "must be UTF-8 text");
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > L.fileBytes) bad("", `is ${Math.ceil(bytes / 1024)} KB; the limit is ${L.fileBytes / 1024} KB`);
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, "")); } catch (error) { bad("", `is not valid JSON (${error.message})`); }
    if (!isObj(data)) bad("", "must be a JSON object");
    exactKeys(data, "", ["version", "title", "summary", "badges", "tabs"]);
    if (data.version !== 1) bad("version", "must be the number 1");
    str(data.title, "title", L.title);
    str(data.summary, "summary", L.summary, { required: false });
    if (data.badges !== undefined) {
      arr(data.badges, "badges", { min: 0, max: L.badges }).forEach((badge, i) => {
        const p = `badges[${i}]`;
        if (!isObj(badge)) bad(p, "must be an object with a label");
        exactKeys(badge, p, ["label", "tone"]);
        str(badge.label, `${p}.label`, L.badgeLabel);
        tone(badge.tone, `${p}.tone`, { required: false });
      });
    }
    arr(data.tabs, "tabs", { min: 1, max: L.tabs }).forEach((tab, t) => {
      const tp = `tabs[${t}]`;
      if (!isObj(tab)) bad(tp, "must be an object with a title and panels");
      exactKeys(tab, tp, ["title", "panels"]);
      str(tab.title, `${tp}.title`, L.tabTitle);
      arr(tab.panels, `${tp}.panels`, { min: 1, max: L.panelsPerTab }).forEach((panel, p) => {
        const pp = `${tp}.panels[${p}]`;
        if (!isObj(panel)) bad(pp, "must be an object with blocks");
        exactKeys(panel, pp, ["title", "blocks"]);
        str(panel.title, `${pp}.title`, L.panelTitle, { required: false });
        arr(panel.blocks, `${pp}.blocks`, { min: 1, max: L.blocksPerPanel }).forEach((block, b) => checkBlock(block, `${pp}.blocks[${b}]`, opts));
      });
    });
    return { ok: true, report: data };
  } catch (error) {
    if (error instanceof Invalid) return fail(error.path, error.message);
    throw error;
  }
}

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

function renderBlock(block, opts) {
  switch (block.type) {
    case "paragraph": return `<p>${esc(block.text)}</p>`;
    case "list": {
      const tag = block.ordered ? "ol" : "ul";
      return `<${tag}>${block.items.map((item) => `<li>${esc(item)}</li>`).join("")}</${tag}>`;
    }
    case "table":
      return `<div class="table-wrap" tabindex="0"><table><thead><tr>${block.headers.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${block.rows.map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    case "code":
      return `<pre tabindex="0"><code>${esc(block.text)}</code></pre>`;
    case "callout":
      return `<div class="callout tone-${esc(block.tone)}" role="note"><span class="pill tone-${esc(block.tone)}">${esc(block.label)}</span><p>${esc(block.text)}</p></div>`;
    case "image": {
      const url = typeof opts.imageUrl === "function" ? opts.imageUrl(block.id) : "";
      return `<figure><a href="${esc(url)}" target="_blank" rel="noopener"><img loading="lazy" src="${esc(url)}" alt="${esc(block.alt)}"></a>${block.caption ? `<figcaption>${esc(block.caption)}</figcaption>` : ""}</figure>`;
    }
    default: return "";
  }
}

const CSS = `
:root{color-scheme:dark;--bg:#0b0d12;--surface:#141821;--surface2:#1b2130;--line:#2a3142;--text:#e8ecf4;--muted:#9aa4b8;--blue:#5b8cff;--green:#35d07f;--amber:#ffb454;--red:#ff6b6b;--gray:#8b94a7}
*{box-sizing:border-box}html,body{margin:0}body{background:var(--bg);color:var(--text);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--blue)}
.top{display:flex;align-items:center;gap:14px;padding:10px 24px;border-bottom:1px solid var(--line);color:var(--muted);font-size:13px}
.top a{text-decoration:none;color:var(--text);border:1px solid var(--line);border-radius:8px;padding:4px 10px}
header.report{padding:22px 24px 0}
header.report h1{margin:0 0 6px;font-size:26px;line-height:1.2}
.badges{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}
.summary{margin:6px 0 0;color:var(--muted);max-width:90ch;white-space:pre-wrap}
.tabs{display:flex;flex-wrap:wrap;gap:4px;padding:14px 24px 0;border-bottom:1px solid var(--line);margin-top:14px}
.tab{appearance:none;background:none;border:0;border-bottom:3px solid transparent;color:var(--muted);font:inherit;font-weight:600;padding:9px 14px;cursor:pointer}
.tab:hover{color:var(--text)}.tab[aria-selected=true]{color:var(--text);border-bottom-color:var(--blue)}
.tab:focus-visible{outline:2px solid var(--blue);outline-offset:-2px;border-radius:6px}
main{padding:20px 24px 48px}
.tabpanel[hidden]{display:none}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:16px;align-items:start}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:16px 18px;min-width:0}
.panel h2{margin:0 0 10px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.panel p{margin:0 0 10px;white-space:pre-wrap;overflow-wrap:anywhere}.panel>*:last-child{margin-bottom:0}
.panel ul,.panel ol{margin:0 0 10px;padding-left:22px}.panel li{margin:3px 0;overflow-wrap:anywhere}
.table-wrap{overflow-x:auto;margin:0 0 10px;border:1px solid var(--line);border-radius:8px}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{padding:7px 10px;text-align:left;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
th{background:var(--surface2);color:var(--muted);font-weight:600}tr:last-child td{border-bottom:0}
pre{margin:0 0 10px;background:#0a0c10;border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow-x:auto;font:13px/1.5 ui-monospace,Consolas,monospace}
figure{margin:0 0 10px}figure img{max-width:100%;height:auto;border-radius:8px;border:1px solid var(--line)}figcaption{color:var(--muted);font-size:13px;margin-top:4px}
.callout{border:1px solid var(--line);border-left-width:4px;border-radius:8px;padding:9px 12px;margin:0 0 10px;background:var(--surface2)}
.callout p{margin:6px 0 0}
.callout.tone-green{border-left-color:var(--green)}.callout.tone-amber{border-left-color:var(--amber)}.callout.tone-red{border-left-color:var(--red)}.callout.tone-blue{border-left-color:var(--blue)}.callout.tone-gray{border-left-color:var(--gray)}
.pill{display:inline-block;font-size:12px;font-weight:700;letter-spacing:.03em;border-radius:6px;padding:2px 8px;border:1px solid currentColor}
.pill.tone-green{color:var(--green);background:#35d07f22}.pill.tone-amber{color:var(--amber);background:#ffb45422}.pill.tone-red{color:var(--red);background:#ff6b6b22}.pill.tone-blue{color:var(--blue);background:#5b8cff22}.pill.tone-gray,.pill:not([class*=" tone-"]){color:var(--gray);background:#8b94a722}
.note{color:var(--muted);font-size:12px;margin-top:28px}
@media(max-width:640px){header.report,main,.top{padding-left:14px;padding-right:14px}.tabs{padding-left:14px;padding-right:14px;overflow-x:auto;flex-wrap:nowrap}.tab{white-space:nowrap}}
`;

// The tab behavior. Served by Agent Room itself under a nonce; it reads and writes only
// the DOM and location.hash. Without it (JS off) every tab is shown, stacked.
const SCRIPT = `
(function(){
  var tabs=[].slice.call(document.querySelectorAll('[role=tab]'));
  var panels=[].slice.call(document.querySelectorAll('[role=tabpanel]'));
  if(!tabs.length)return;
  function select(i,focus,push){
    i=Math.max(0,Math.min(tabs.length-1,i));
    tabs.forEach(function(t,n){var on=n===i;t.setAttribute('aria-selected',on?'true':'false');t.tabIndex=on?0:-1;panels[n].hidden=!on});
    if(focus)tabs[i].focus();
    if(push){try{history.replaceState(null,'','#tab='+(i+1))}catch(e){}}
  }
  function fromHash(){var m=/^#tab=(\\d+)$/.exec(location.hash);return m?Number(m[1])-1:0}
  tabs.forEach(function(t,n){
    t.addEventListener('click',function(){select(n,false,true)});
    t.addEventListener('keydown',function(e){
      var k=e.key,to=null;
      if(k==='ArrowRight')to=(n+1)%tabs.length;else if(k==='ArrowLeft')to=(n-1+tabs.length)%tabs.length;
      else if(k==='Home')to=0;else if(k==='End')to=tabs.length-1;
      if(to!==null){e.preventDefault();select(to,true,true)}
    });
  });
  window.addEventListener('hashchange',function(){select(fromHash(),false,false)});
  document.documentElement.classList.add('js');
  select(fromHash(),false,false);
})();
`;

export function reportCsp(nonce) {
  // Same-origin images only; the page's own nonce'd script; no network, frames or forms.
  return `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;
}

export function renderReportPage(report, opts = {}) {
  const nonce = String(opts.nonce || "");
  if (!/^[A-Za-z0-9+/=_-]{8,}$/.test(nonce)) throw new Error("renderReportPage needs a nonce");
  const badges = (report.badges || []).map((b) => `<span class="pill tone-${esc(b.tone || "gray")}">${esc(b.label)}</span>`).join("");
  const tabButtons = report.tabs.map((tab, t) =>
    `<button class="tab" role="tab" id="tab-${t}" aria-controls="panel-${t}" aria-selected="${t === 0}" tabindex="${t === 0 ? 0 : -1}" type="button">${esc(tab.title)}</button>`).join("");
  const tabPanels = report.tabs.map((tab, t) =>
    `<section class="tabpanel" role="tabpanel" id="panel-${t}" aria-labelledby="tab-${t}" ${t === 0 ? "" : 'data-later="1"'}><div class="grid">${tab.panels.map((panel) =>
      `<article class="panel">${panel.title ? `<h2>${esc(panel.title)}</h2>` : ""}${panel.blocks.map((block) => renderBlock(block, opts)).join("")}</article>`).join("")}</div></section>`).join("");
  const back = opts.backHref ? `<a href="${esc(opts.backHref)}">Back to room</a>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(report.title)}</title><style>${CSS}</style></head><body>
<div class="top">${back}<span>${esc(opts.roomTitle || "Agent Room report")}</span></div>
<header class="report"><h1>${esc(report.title)}</h1>${badges ? `<div class="badges">${badges}</div>` : ""}${report.summary ? `<p class="summary">${esc(report.summary)}</p>` : ""}</header>
<div class="tabs" role="tablist" aria-label="Report sections">${tabButtons}</div>
<main>${tabPanels}<p class="note">Labels such as Approved or Proposed are the agent's report text. They do not record an approval.</p></main>
<script nonce="${esc(nonce)}">${SCRIPT}</script></body></html>`;
}
