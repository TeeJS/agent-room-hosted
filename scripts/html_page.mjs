import { parse, serialize } from "./vendor/parse5.mjs";

export const HTML_LIMIT = 2 * 1024 * 1024;
const words = text => new Set(text.split(/\s+/));
const htmlTags = words("html head body title meta style main header footer nav section article aside div span p h1 h2 h3 h4 h5 h6 ol ul li dl dt dd figure figcaption blockquote pre code strong b em i small br hr mark sup sub time abbr kbd samp table caption thead tbody tfoot tr th td colgroup col img a details summary form fieldset legend label input textarea button");
const svgTags = words("svg g defs symbol use title desc rect circle ellipse line polyline polygon path text tspan textPath marker clipPath linearGradient radialGradient stop pattern mask");
const htmlAttrs = words("id class style title lang dir role tabindex hidden charset name content type value checked required placeholder rows cols maxlength for scope colspan rowspan open start alt width height datetime loading");
const svgAttrs = words("viewBox preserveAspectRatio xmlns x y x1 x2 y1 y2 cx cy r rx ry width height d points fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset opacity transform text-anchor dominant-baseline font-family font-size font-weight font-style letter-spacing dx dy marker-start marker-mid marker-end markerWidth markerHeight markerUnits orient refX refY clip-path clip-rule mask offset stop-color stop-opacity gradientUnits gradientTransform patternUnits vector-effect pathLength");
const inputKey = /^[A-Za-z][\w-]{0,59}$/;
const optionValue = /^[\w.-]{1,80}$/;
const fragment = /^#[A-Za-z_][\w:.-]*$/;
const escape = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const attr = (node, name) => node.attrs?.find(a => a.name === name)?.value;
const has = (node, name) => attr(node, name) !== undefined;
const textOf = node => node.nodeName === "#text" ? node.value : (node.childNodes || []).map(textOf).join("");
function labelText(node) {
  if (node.nodeName === "#text") return node.value.trim();
  return (node.childNodes || []).map(labelText).filter(Boolean).join(" ").replace(/\s+/g, " ");
}
function all(node, tag) {
  return (node.childNodes || []).flatMap(child => [...(child.tagName === tag ? [child] : []), ...all(child, tag)]);
}
function requireValue(ok, message) { if (!ok) throw new Error(message); }

function checkCss(css) {
  requireValue(!/@import\b/i.test(css), "Use embedded styles instead of CSS imports");
  for (const match of css.matchAll(/url\(\s*['"]?([^)'"]+)/gi)) {
    requireValue(fragment.test(match[1].trim()), "CSS resources must use local fragment IDs");
  }
}
function checkNode(node, depth, state) {
  requireValue(depth <= 70 && ++state.count <= 30000, "HTML page is too deeply nested or has too many nodes");
  if (node.tagName) {
    const svg = node.namespaceURI === "http://www.w3.org/2000/svg";
    requireValue((svg ? svgTags : htmlTags).has(node.tagName), "Unsupported element: " + node.tagName);
    for (const a of node.attrs) {
      const key = a.name;
      if (key === "href") {
        requireValue(fragment.test(a.value) && (svg || node.tagName === "a"), "Links must refer to a section in this page");
      } else if (key === "src") {
        requireValue(node.tagName === "img" && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(a.value), "Images must be embedded PNG, JPEG, GIF or WebP");
      } else {
        requireValue(!a.prefix && (htmlAttrs.has(key) || (svg && svgAttrs.has(key)) || /^(aria|data)-[a-z0-9-]+$/.test(key)), "Unsupported attribute " + key + " on " + node.tagName);
      }
      if (key === "style" || (svg && a.value.includes("url("))) checkCss(a.value);
    }
    if (node.tagName === "style") checkCss(textOf(node));
    if (node.tagName === "meta") requireValue(has(node,"charset") || attr(node,"name") === "viewport", "Only charset and viewport metadata are supported");
    if (node.tagName === "input") requireValue(["radio","checkbox"].includes(attr(node,"type")), "Use radio or checkbox inputs");
  }
  for (const child of node.childNodes || []) checkNode(child, depth + 1, state);
}

const otherLabel = "Other — see notes";
function generatedNode(markup) {
  const body = all(parse(markup), "body")[0];
  return body.childNodes[0];
}

function decisionsOf(doc) {
  const forms = all(doc, "form");
  if (!forms.length) return null;
  requireValue(forms.length === 1 && has(forms[0], "data-room-decisions"), "Use one form with data-room-decisions");
  const form = forms[0];
  const groups = all(form, "fieldset");
  requireValue(groups.length > 0 && groups.length <= 16, "Use 1–16 decision fieldsets");
  const names = new Set();
  let choiceCount = 0;
  const questions = groups.map(field => {
    const legend = field.childNodes.find(n => n.tagName === "legend");
    const prompt = legend && textOf(legend).trim();
    requireValue(prompt && prompt.length <= 240, "Each decision needs a legend of up to 240 characters");
    const inputs = all(field, "input");
    requireValue(inputs.length > 0 && inputs.length <= 12 && !all(field,"fieldset").length, "Use 1–12 choices per fieldset without nested fieldsets");
    choiceCount += inputs.length;
    const name = attr(inputs[0],"name"), type = attr(inputs[0],"type");
    requireValue(inputKey.test(name || "") && name !== "notes" && !names.has(name), "Give each decision a unique field name");
    names.add(name);
    const values = new Set();
    const labels = all(field, "label");
    const options = inputs.map(input => {
      const value = attr(input,"value"), id = attr(input,"id");
      requireValue(attr(input,"name") === name && attr(input,"type") === type && optionValue.test(value || "") && !values.has(value), "Choices need one shared name/type and distinct short values in " + name);
      requireValue(!has(input,"checked"), "Leave decision choices unselected until the reviewer answers " + name);
      values.add(value);
      const label = labels.find(l => (id && attr(l,"for") === id) || all(l,"input").includes(input));
      const caption = label && labelText(all(label, "b")[0] || label);
      requireValue(caption && caption.length <= 200, "Give each choice a visible label in " + name);
      return {value, label:caption, exclusive:has(input,"data-room-exclusive")};
    });
    const authoredOther = options.find(option => /^other(?:\s*[-–—:]\s*see notes)?$/iu.test(option.label));
    if (authoredOther) {
      authoredOther.requiresNotes = true;
      inputs[options.indexOf(authoredOther)].attrs.push({name:"data-room-needs-note", value:""});
    } else {
      // The colon is outside the allowed alphabet for authored values, so it cannot collide.
      const value = ":other";
      const style = attr(labels[0], "class") || "";
      const label = generatedNode('<label class="' + escape(style) + '"><input type="' + type +
        '" name="' + escape(name) + '" value=":other" data-room-needs-note><span>' + otherLabel + '</span></label>');
      label.parentNode = field;
      field.childNodes.push(label);
      choiceCount++;
      options.push({value, label:otherLabel, requiresNotes:true});
    }
    return {name, prompt, multiple:type === "checkbox", options};
  });
  requireValue(all(form,"input").length === choiceCount, "Decision inputs must belong to a fieldset");
  const notes = all(form,"textarea");
  requireValue(notes.length <= 1 && (!notes.length || attr(notes[0],"name") === "notes"), "Use one optional notes textarea named notes");
  const submit = all(form,"button").find(b => attr(b,"type") === "submit");
  requireValue(submit, "Add a submit button to review choices");
  if (!notes.length) {
    const label = generatedNode('<label>Notes <textarea name="notes" rows="3" maxlength="4000"></textarea></label>');
    label.parentNode = submit.parentNode;
    const children = label.parentNode.childNodes;
    children.splice(children.indexOf(submit), 0, label);
  }
  return {questions, notes:true};
}

export function readHtmlPage(bytes) {
  requireValue(bytes.length <= HTML_LIMIT, "HTML page exceeds 2 MiB");
  let source;
  try { source = new TextDecoder("utf-8", {fatal:true}).decode(bytes); }
  catch { throw new Error("HTML page must be UTF-8 text"); }
  const doc = parse(source);
  checkNode(doc, 0, {count:0});
  const title = all(doc,"title").find(n => n.namespaceURI === "http://www.w3.org/1999/xhtml");
  const decisions = decisionsOf(doc);
  return {title:title ? textOf(title).trim().slice(0,200) : "", html:serialize(doc), decisions};
}

export function reviewChoices(schema, choices, notes) {
  requireValue(schema && Array.isArray(choices) && choices.length === schema.questions.length, "Answer every decision");
  requireValue(typeof notes === "string" && notes.length <= 4000 && (schema.notes || !notes), "Invalid notes");
  const items = schema.questions.map((q,i) => {
    const selected = choices[i];
    requireValue(Array.isArray(selected) && selected.length && selected.length <= q.options.length && (q.multiple || selected.length === 1) && new Set(selected).size === selected.length, "Choose an answer for " + q.prompt);
    requireValue(selected.length === 1 || !q.options.some(o => o.exclusive && selected.includes(o.value)), "Select the exclusive option on its own for " + q.prompt);
    requireValue(notes.trim() || !q.options.some(o => o.requiresNotes && selected.includes(o.value)), "Add a note explaining Other for " + q.prompt);
    const labels = selected.map(v => q.options.find(o=>o.value===v)?.label);
    requireValue(labels.every(Boolean), "Unknown choice for " + q.prompt);
    return { question:q.prompt, answer:labels.join(", ") };
  });
  if (notes.trim()) items.push({question:"Notes", answer:notes.trim()});
  const answer = items.map(item => item.question + " — " + item.answer).join("\n");
  requireValue(answer.length <= 19500, "Selections and notes exceed the reply length limit");
  return {answer, items};
}

export function framePage(page, nonce, {closed = false, decision = null} = {}) {
  if (closed && page.decisions) {
    const doc = parse(page.html);
    const form = all(doc, "form")[0];
    for (const [i, field] of all(form, "fieldset").entries()) {
      for (const input of all(field, "input")) {
        if (decision?.choices?.[i]?.includes(attr(input, "value"))) input.attrs.push({name:"checked",value:""});
        input.attrs.push({name:"disabled",value:""});
      }
    }
    const notes = all(form, "textarea")[0];
    notes.attrs.push({name:"readonly",value:""});
    notes.childNodes = [{nodeName:"#text", value:decision?.notes || "", parentNode:notes}];
    for (const button of all(form, "button")) button.attrs.push({name:"disabled",value:""});
    return serialize(doc);
  }
  const script = `document.addEventListener('change', event => {
    const input = event.target;
    if (!input.matches('form[data-room-decisions] input[type=checkbox]:checked')) return;
    const field = input.closest('fieldset');
    if (!field) return;
    for (const peer of field.querySelectorAll('input:checked')) {
      if (peer !== input && (input.hasAttribute('data-room-exclusive') || peer.hasAttribute('data-room-exclusive'))) peer.checked = false;
    }
  });
  document.addEventListener('submit', event => {
    event.preventDefault();
    const form = event.target;
    const fields = Array.from(Element.prototype.querySelectorAll.call(form, 'fieldset'));
    const choices = fields.map(field =>
      Array.from(field.querySelectorAll('input:checked'), input => input.value));
    if (choices.some(group => !group.length)) {
      const field = fields.find(f=>!f.querySelector('input:checked'));
      const input = field.querySelector('input');
      input.setCustomValidity('Choose an answer before continuing.');
      input.reportValidity(); input.setCustomValidity(''); return;
    }
    const notes = Element.prototype.querySelector.call(form,'textarea');
    if (fields.some(field=>field.querySelector('input[data-room-needs-note]:checked')) && !notes.value.trim()) {
      notes.setCustomValidity('Explain your Other choice in Notes.');
      notes.focus(); notes.reportValidity(); notes.setCustomValidity(''); return;
    }
    parent.postMessage({kind:'room-review-choices',choices,notes:notes.value}, '*');
  });`;
  return page.html + '<script nonce="' + escape(nonce) + '">' + script + '</script>';
}
