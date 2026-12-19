const esc = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

function startViewer() {
  const frame = document.querySelector("iframe");
  const dialog = document.querySelector("dialog");
  const summary = document.querySelector("#answers");
  const send = document.querySelector("#confirm");
  const status = document.querySelector("#status");
  const endpoint = document.body.dataset.ask;
  const pageId = document.body.dataset.page;
  let pending = null;
  let busy = false;
  async function post(action, body) {
    const response = await fetch(endpoint + "/" + action, {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body),
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      throw new Error(problem.error || "Could not reach the room. Reopen this page and try again.");
    }
    return response.json();
  }
  window.addEventListener("message", async event => {
    if (event.source !== frame.contentWindow || event.origin !== "null" || event.data?.kind !== "room-review-choices" || busy || dialog.open) return;
    if (!endpoint) { status.textContent = "This page is read-only. Open it from an outstanding review request to submit decisions."; return; }
    busy = true;
    const draft = {page_id:pageId, choices:event.data.choices, notes:event.data.notes};
    try {
      const result = await post("review", draft);
      summary.replaceChildren();
      for (const item of result.items) {
        const row = document.createElement("div");
        const term = document.createElement("dt");
        const detail = document.createElement("dd");
        term.textContent = item.question;
        detail.textContent = item.answer;
        row.append(term, detail);
        summary.append(row);
      }
      document.querySelector("#error").textContent = "";
      pending = draft;
      dialog.showModal();
      document.querySelector("#edit").focus();
    } catch (error) { status.textContent = error.message; }
    finally { busy = false; }
  });
  document.querySelector("#edit").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { pending = null; });
  send.addEventListener("click", async () => {
    if (!pending || busy) return;
    busy = true;
    send.disabled = true;
    try {
      await post("answer", pending);
      dialog.close();
      status.textContent = "Decisions sent to the asking agent.";
      frame.inert = true;
    } catch (error) { document.querySelector("#error").textContent = error.message; }
    finally { busy = false; send.disabled = false; }
  });
}

export function htmlViewer({room, title, id, ask, nonce}) {
  const base = "/api/rooms/" + encodeURIComponent(room.code);
  const endpoint = ask && ask.status === "open" && room.status === "open" ? base + "/asks/" + ask.id : "";
  const initialStatus = ask && !endpoint ? "This review is closed. You can still read the page." : "";
  const saved = ask?.answer == null ? "" : '<details id="savedAnswers" open><summary>Your answer</summary><p>' + esc(ask.answer) + '</p></details>';
  const caption = ask ? "Review for " + ask.sender + " · #" + ask.id : room.title;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style> *{box-sizing:border-box}body{margin:0;background:#151a23;color:#fafbff;font:16px/1.45 system-ui,sans-serif;display:flex;flex-direction:column;height:100dvh}header{display:flex;flex-wrap:wrap;gap:.5rem 1rem;align-items:center;padding:.6rem 1rem}a{color:#a8caff}header strong{flex:1}header small{color:#c0c8d4}#savedAnswers{padding:.5rem 1rem;background:#233044;max-height:30vh;overflow:auto}#savedAnswers summary{cursor:pointer;font-weight:650}#savedAnswers p{white-space:pre-wrap;overflow-wrap:anywhere}iframe{flex:1;width:100%;background:white;border:0}dialog{border:1px solid #a1adba;border-radius:12px;width:min(36rem,92%);max-height:85dvh;padding:1.2rem}dialog::backdrop{background:#091320a8}dl{overflow-wrap:anywhere}dl div{margin:.8rem 0;padding-left:.8rem;border-left:3px solid #7296bf}dt{font-weight:650}dd{margin:.2rem 0;white-space:pre-wrap}button{padding:.65rem .9rem;font:inherit;border:1px solid #627088;border-radius:.4rem;cursor:pointer}#confirm{background:#203c70;color:white}#status:not(:empty){padding:.6rem 1rem}#error{color:#a22427}</style>
<body data-ask="${esc(endpoint)}" data-page="${esc(id)}"><header><a href="/rooms/${encodeURIComponent(room.code)}">Back to room</a><strong>${esc(caption)}</strong><small>Agent-authored page</small></header>
<div id="status" role="status">${esc(initialStatus)}</div>${saved}<iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" title="${esc(title)}" src="${base}/attachments/${encodeURIComponent(id)}?frame=1&amp;ask=${encodeURIComponent(ask?.id || "")}"></iframe>
<dialog aria-labelledby="heading"><h2 id="heading">Confirm your decisions</h2><p>${esc(caption)}</p><dl id="answers"></dl><p id="error" role="alert"></p><button id="edit">Back to choices</button> <button id="confirm">Confirm and send</button></dialog>
<script nonce="${esc(nonce)}">(${startViewer.toString()})();</script></body></html>`;
}
