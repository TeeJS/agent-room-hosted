// Numbered review rounds with structured verdicts.
//
// One agent (the author) puts a version of something in front of named reviewers. Each
// reviewer answers APPROVED, REVISE or BLOCKED for that round. When all have answered, the
// author posts the next version, which starts the next round and clears earlier approvals.
// It ends when every reviewer approves the same round, or at the round limit, and either
// way the human gets one Needs-you entry. Agents' approval is never the human's approval.
//
// Everything here works on a room object inside the server's write lock. It throws
// ReviewError before changing anything, so a refused request never leaves half a change.
// Verdicts travel as ordinary "agent" messages, so clients and bridges that know nothing
// about reviews still show them and wake on them.

export const VERDICTS = ["APPROVED", "REVISE", "BLOCKED"];
export const SEVERITIES = ["high", "medium", "low"];
export const DEFAULT_ROUNDS = 3;
export const MAX_ROUNDS = 10;
const MAX_REVIEWERS = 10;
const MAX_FINDINGS = 50;
const MESSAGE_LIMIT = 20000; // addMessage cuts longer text without a word; refuse it here instead

export class ReviewError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (message, status = 400) => { throw new ReviewError(status, message); };

const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const listNames = (names) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
const currentRound = (review) => review.rounds.at(-1);
const verdictOf = (round, name) => round.verdicts.find((entry) => same(entry.reviewer, name));
const waitingOn = (review) => review.reviewers.filter((name) => !verdictOf(currentRound(review), name));

function line(value, label, max, { required = true } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) fail(`${label} is required`);
    return "";
  }
  if (typeof value !== "string") fail(`${label} must be text`);
  const text = value.trim();
  if (!text && required) fail(`${label} is required`);
  if (text.length > max) fail(`${label} is too long (${text.length} characters; the limit is ${max})`);
  return text;
}

function lines(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${label} must be a list of short texts`);
  if (value.length > 50) fail(`${label} can have at most 50 entries`);
  return value.map((item, index) => line(item, `${label} entry ${index + 1}`, 1000));
}

function onlyKeys(value, allowed, label) {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) fail(`${label} has unknown field${extra.length > 1 ? "s" : ""}: ${extra.join(", ")}. Allowed: ${allowed.join(", ")}`);
}

/** Check a verdict file and return it in one normal shape. */
export function parseVerdict(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("The verdict must be a JSON object");
  onlyKeys(value, ["verdict", "summary", "findings", "coverage", "limitations"], "The verdict");
  const verdict = String(value.verdict || "").trim().toUpperCase();
  if (!VERDICTS.includes(verdict)) fail(`verdict must be one of ${VERDICTS.join(", ")}`);
  const summary = line(value.summary, "summary", 4000);
  if (value.findings !== undefined && !Array.isArray(value.findings)) fail("findings must be a list");
  const raw = value.findings || [];
  if (raw.length > MAX_FINDINGS) fail(`findings can have at most ${MAX_FINDINGS} entries`);
  const findings = raw.map((item, index) => {
    const label = `finding ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) fail(`${label} must be an object`);
    onlyKeys(item, ["severity", "where", "evidence", "fix"], label);
    const severity = String(item.severity || "").trim().toLowerCase();
    if (!SEVERITIES.includes(severity)) fail(`${label}: severity must be high, medium or low`);
    return {
      severity,
      where: line(item.where, `${label}: where`, 500),
      evidence: line(item.evidence, `${label}: evidence`, 4000),
      fix: line(item.fix, `${label}: fix`, 4000),
    };
  });
  const coverage = lines(value.coverage, "coverage");
  const limitations = lines(value.limitations, "limitations");
  const serious = findings.filter((item) => item.severity !== "low").length;
  if (verdict === "APPROVED" && serious) fail(`APPROVED cannot carry high or medium findings (this has ${serious}). Use REVISE, or lower the severity if they are only suggestions.`);
  if (verdict === "REVISE" && !findings.length) fail("REVISE needs at least one finding that says what to change");
  if (verdict === "BLOCKED" && !limitations.length) fail("BLOCKED needs at least one entry in limitations that says what stopped you");
  if (verdict !== "BLOCKED" && !coverage.length) fail(`${verdict} needs coverage: list what you actually checked`);
  return { verdict, summary, findings, coverage, limitations };
}

/** reviewing | revising | blocked while open; otherwise approved | unresolved | stopped. */
export function phaseOf(review) {
  if (review.status !== "open") return review.status;
  if (waitingOn(review).length) return "reviewing";
  const round = currentRound(review);
  return review.reviewers.some((name) => verdictOf(round, name).verdict === "BLOCKED") ? "blocked" : "revising";
}

/** What anyone may see. A held verdict shows only that it is in, never what it says. */
export function publicReview(review, { detail = false } = {}) {
  return {
    id: review.id, title: review.title, author: review.author, reviewers: review.reviewers,
    dropped: review.dropped, limit: review.limit, status: review.status, phase: phaseOf(review),
    round: review.rounds.length, waiting: review.status === "open" ? waitingOn(review) : [],
    rounds: review.rounds.map((round) => ({
      number: round.number, version: round.version, message_id: round.message_id, started_at: round.started_at,
      files: round.files.map(({ id, filename, sha256 }) => ({ id, filename, sha256 })), commit: round.commit,
      held: round.held, ...(detail && { note: round.note }),
      verdicts: round.verdicts.map((entry) => round.held ? { reviewer: entry.reviewer, held: true } : {
        reviewer: entry.reviewer, verdict: entry.verdict, problems: entry.findings.length, message_id: entry.message_id,
        ...(detail && { summary: entry.summary, findings: entry.findings, coverage: entry.coverage, limitations: entry.limitations }),
      }),
    })),
  };
}
// needs_human: this review still has an unanswered entry in the Needs-you tray.
export const publicReviews = (room, options) => (room.reviews || []).map((review) => ({
  ...publicReview(review, options),
  needs_human: (room.asks || []).some((ask) => ask.status === "open" && ask.review_id === review.id),
}));

function verdictText(review, round, entry) {
  const count = entry.verdict === "APPROVED" ? (entry.findings.length ? `, ${plural(entry.findings.length, "suggestion")}` : "")
    : entry.findings.length ? `, ${plural(entry.findings.length, "problem")}` : "";
  const out = [`${entry.verdict}${count}: "${review.title}", round ${round.number} of ${review.limit}, version ${round.version} (review ${review.id}, for ${review.author})`, "", entry.summary];
  entry.findings.forEach((item, index) => out.push("", `${index + 1}. [${item.severity}] ${item.where}`, `Evidence: ${item.evidence}`, `Fix: ${item.fix}`));
  if (entry.coverage.length) out.push("", `Checked: ${entry.coverage.join("; ")}`);
  if (entry.limitations.length) out.push("", `Limits: ${entry.limitations.join("; ")}`);
  return out.join("\n");
}

/**
 * Bind the review actions to the server's own helpers:
 *   addMessage(room, sender, content, kind), addAsk(room, message, implicit),
 *   attach(room, ids, messageId) -> snapshots, now(), human(room) -> viewer name (added as a participant)
 */
export function createReviews({ addMessage, addAsk, attach, now, human }) {
  const system = (room, content) => addMessage(room, "Room", content, "system");

  function find(room, id) {
    const reviews = room.reviews || [];
    if (id === undefined || id === null || id === "") {
      const open = reviews.filter((review) => review.status === "open");
      if (open.length === 1) return open[0];
      fail(open.length ? `Several reviews are open (${open.map((r) => `${r.id}: ${r.title}`).join("; ")}). Say which with --review` : "No review is open in this room", open.length ? 400 : 404);
    }
    return reviews.find((review) => review.id === Number(id)) || fail(`Review ${id} not found in this room`, 404);
  }
  const findOpen = (room, id) => {
    const review = find(room, id);
    if (review.status !== "open") fail(`Review ${review.id} is already ${review.status}`, 409);
    return review;
  };
  const agent = (room, name) => (room.participants || []).find((person) => person.role === "agent" && same(person.name, name))?.name;
  const member = (room, name) => agent(room, name) || fail(`${name || "You"} must join the room as an agent first`, 403);

  function subject(room, body) {
    const ids = body.attachments ?? [];
    if (!Array.isArray(ids) || ids.length > 20) fail("attachments must be a list of up to 20 attachment IDs");
    const files = [...new Set(ids)].map((id) => {
      const entry = typeof id === "string" && Object.hasOwn(room.attachments || {}, id) ? room.attachments[id] : fail("An attachment was not found in this room");
      return { id: entry.id, filename: entry.filename, sha256: entry.sha256 || null };
    });
    return { files, commit: line(body.commit, "commit", 200, { required: false }) };
  }
  const fingerprint = (round) => JSON.stringify([round.files.map((file) => `${file.filename}:${file.sha256 || file.id}`).sort(), round.commit]);

  function openRound(room, review, round) {
    const names = review.reviewers.join(", ");
    const text = [
      `${names}: please review "${review.title}" by ${review.author}.`,
      `Review ${review.id}, round ${round.number} of ${review.limit}, version ${round.version}${round.unchanged ? " (unchanged since the last round; read the note)" : ""}.`,
      ...(round.commit ? [`Commit: ${round.commit}`] : []),
      ...(round.note ? ["", round.note] : []),
      "",
      round.held
        ? "Verdicts stay private until every reviewer has answered. Do not share your opinion in the room before then."
        : round.number > 1 ? "Read this version again. Verdicts from earlier rounds no longer count." : "Read it in full before you answer.",
      `Submit with: review verdict ${room.code} --name YOUR_NAME --review ${review.id} --round ${round.number} --file verdict.json`,
    ].join("\n");
    const message = addMessage(room, review.author, text);
    message.review = { id: review.id, round: round.number, event: "round" };
    const files = attach(room, round.files.map((file) => file.id), message.id);
    if (files.length) message.attachments = files;
    round.message_id = message.id;
  }

  // Entries this review put in the tray are closed once they no longer apply.
  function clearAsks(room, review) {
    for (const ask of room.asks || []) {
      if (ask.review_id === review.id && ask.status === "open") { ask.status = "dismissed"; ask.answered_at = now(); }
    }
  }

  function tray(room, review, sender, content, files = []) {
    const message = addMessage(room, sender, content, "ask");
    message.review = { id: review.id, round: review.rounds.length, event: "result" };
    const attachments = attach(room, files.map((file) => file.id), message.id);
    if (attachments.length) message.attachments = attachments;
    addAsk(room, message, false).review_id = review.id;
  }

  function post(room, review, round, entry) {
    const message = addMessage(room, entry.reviewer, verdictText(review, round, entry));
    message.review = { id: review.id, round: round.number, event: "verdict", verdict: entry.verdict };
    entry.message_id = message.id;
  }

  function reveal(room, review) {
    const round = currentRound(review);
    if (!round.held) return;
    round.held = false;
    for (const entry of round.verdicts) post(room, review, round, entry);
  }

  // Called whenever a verdict arrives or a reviewer is dropped.
  function settle(room, review) {
    const round = currentRound(review);
    if (waitingOn(review).length) return;
    reveal(room, review);
    const entries = review.reviewers.map((name) => verdictOf(round, name));
    const label = `"${review.title}"`;
    const blocked = entries.filter((entry) => entry.verdict === "BLOCKED");
    clearAsks(room, review);
    if (blocked.length) {
      for (const entry of blocked) {
        tray(room, review, entry.reviewer, `DO THIS: ${entry.reviewer} could not review ${label} (round ${round.number}).\nReason: ${entry.limitations.join("; ").slice(0, 1500)}\nReply with a fix, or drop ${entry.reviewer} from the review bar.`);
      }
      return;
    }
    if (entries.every((entry) => entry.verdict === "APPROVED")) {
      review.status = "approved"; review.ended_at = now();
      system(room, `Round ${round.number} of ${review.limit}: every reviewer approved ${label}.`);
      tray(room, review, review.author, `DECISION: ${label} passed agent review in round ${round.number}.\n${listNames(review.reviewers)} approved version ${round.version}. This is their opinion, not your approval.\nApprove it, or say what to change.`, round.files);
      return;
    }
    const open = entries.filter((entry) => entry.verdict === "REVISE");
    const wanting = `${listNames(open.map((entry) => entry.reviewer))} asked for changes to ${label}`;
    if (round.number < review.limit) {
      system(room, `Round ${round.number} of ${review.limit} is complete: ${wanting}. ${review.author} posts the next version.`);
      return;
    }
    review.status = "unresolved"; review.ended_at = now();
    system(room, `Round ${round.number} of ${review.limit} is complete: ${wanting}. The round limit is reached.`);
    const problems = open.flatMap((entry) => entry.findings.map((item) => `- ${entry.reviewer} [${item.severity}] ${item.where}: ${item.evidence.slice(0, 300)}`));
    const shown = problems.slice(0, 12);
    if (problems.length > shown.length) shown.push(`- and ${problems.length - shown.length} more in the verdicts`);
    tray(room, review, review.author, [
      `DECISION: the agents did not agree on ${label} after ${plural(round.number, "round")}.`,
      "Still open:", ...shown,
      ...(round.note ? [`${review.author}'s side: ${round.note.slice(0, 1500)}`] : []),
      "Allow one more round from the review bar, or reply with your decision.",
    ].join("\n"), round.files);
  }

  function start(room, body) {
    const author = member(room, body.name);
    const title = line(body.title, "title", 160);
    if (!Array.isArray(body.reviewers) || !body.reviewers.length) fail("Name at least one reviewer");
    const reviewers = [];
    for (const wanted of body.reviewers) {
      const name = agent(room, String(wanted || "").trim()) || fail(`${wanted} is not an agent in this room. Reviewers must join first.`);
      if (same(name, author)) fail("The author cannot review their own work");
      if (!reviewers.includes(name)) reviewers.push(name);
    }
    if (reviewers.length > MAX_REVIEWERS) fail(`A review can have at most ${MAX_REVIEWERS} reviewers`);
    const limit = body.rounds === undefined ? DEFAULT_ROUNDS : Number(body.rounds);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ROUNDS) fail(`rounds must be a whole number from 1 to ${MAX_ROUNDS}`);
    const { files, commit } = subject(room, body);
    if (!files.length && !commit) fail("Attach what is being reviewed, or name the commit");
    const note = line(body.message, "message", 8000, { required: false });
    const review = {
      id: Math.max(0, ...(room.reviews || []).map((item) => item.id)) + 1,
      title, author, reviewers, dropped: [], limit, status: "open", created_at: now(), ended_at: null, rounds: [],
    };
    // With two or more reviewers the first round is private, so nobody can copy the first answer.
    const round = { number: 1, version: 1, files, commit, note, held: reviewers.length > 1, unchanged: false, message_id: null, started_at: now(), verdicts: [] };
    review.rounds.push(round);
    (room.reviews ||= []).push(review);
    openRound(room, review, round);
    return review;
  }

  function verdict(room, body) {
    const review = findOpen(room, body.review);
    const name = member(room, body.name);
    const round = currentRound(review);
    if (!review.reviewers.some((item) => same(item, name))) fail(`${name} is not a reviewer in review ${review.id} (reviewers: ${review.reviewers.join(", ")})`, 403);
    if (body.round === undefined) fail(`Say which round you reviewed (the current one is ${round.number})`);
    if (Number(body.round) !== round.number) fail(`Round ${body.round} is not the current round. Read version ${round.version} in message #${round.message_id} and submit for round ${round.number}.`, 409);
    const earlier = verdictOf(round, name);
    // A blocked reviewer may answer again once the obstacle is gone. Any other verdict stands for its round.
    if (earlier && (round.held || earlier.verdict !== "BLOCKED")) fail(`${name} already answered round ${round.number}. A new verdict needs a new version from ${review.author}.`, 409);
    const entry = { reviewer: name, ...parseVerdict(body.verdict), message_id: null, created_at: now() };
    if (verdictText(review, round, entry).length > MESSAGE_LIMIT) fail(`The verdict is too long for one room message (limit ${MESSAGE_LIMIT} characters). Shorten the evidence, or attach a file with send and refer to it.`);
    if (earlier) round.verdicts.splice(round.verdicts.indexOf(earlier), 1);
    round.verdicts.push(entry);
    if (round.held) {
      const answered = review.reviewers.length - waitingOn(review).length;
      system(room, `${name}'s verdict on "${review.title}" is in (${answered} of ${review.reviewers.length}). ${waitingOn(review).length ? "It stays private until all are in." : "All verdicts are now shown."}`);
    } else post(room, review, round, entry);
    settle(room, review);
    return review;
  }

  function revise(room, body) {
    const review = findOpen(room, body.review);
    const name = member(room, body.name);
    if (!same(name, review.author)) fail(`Only the author (${review.author}) can post the next version`, 403);
    const waiting = waitingOn(review);
    if (waiting.length) fail(`Round ${review.rounds.length} is not finished. Still waiting for ${listNames(waiting)}.`, 409);
    if (review.rounds.length >= review.limit) fail(`Round ${review.limit} was the last one. The human can allow one more round.`, 409);
    const last = currentRound(review);
    const note = line(body.message, "message", 8000);
    let { files, commit } = subject(room, body);
    if (!files.length && !commit) ({ files, commit } = last); // same version, arguing the findings instead
    const unchanged = fingerprint({ files, commit }) === fingerprint(last);
    const round = { number: last.number + 1, version: last.version + (unchanged ? 0 : 1), files, commit, note, held: false, unchanged, message_id: null, started_at: now(), verdicts: [] };
    clearAsks(room, review);
    review.rounds.push(round);
    openRound(room, review, round);
    return review;
  }

  function end(room, review, reason) {
    reveal(room, review); // verdicts already given belong in the record
    clearAsks(room, review);
    review.status = "stopped"; review.ended_at = now();
    system(room, `Review ${review.id}, "${review.title}", was stopped: ${reason}`);
  }

  function stop(room, body) {
    const review = findOpen(room, body.review);
    const name = member(room, body.name);
    if (!same(name, review.author)) fail(`Only the author (${review.author}) or the human can stop this review`, 403);
    end(room, review, `${name} withdrew it.`);
    return review;
  }

  // ---- Human only (the server checks the viewer lane before calling these) ----
  function viewerAction(room, id, action, body) {
    const review = find(room, id);
    if (action === "stop") {
      if (review.status !== "open") fail(`Review ${review.id} is already ${review.status}`, 409);
      const who = human(room);
      end(room, review, `${who} ended it.`);
      addMessage(room, who, `@${review.author} I stopped the review of "${review.title}".`, "human");
    } else if (action === "extend") {
      const revising = phaseOf(review) !== "reviewing" && ["open", "unresolved"].includes(review.status);
      if (!revising || review.rounds.length < review.limit) fail("Another round can be added only after the last round ends without agreement", 409);
      const who = human(room);
      clearAsks(room, review);
      review.limit += 1; review.status = "open"; review.ended_at = null;
      addMessage(room, who, `@${review.author} One more round is allowed for "${review.title}" (round ${review.limit}). Post the next version.`, "human");
    } else if (action === "drop") {
      if (review.status !== "open") fail(`Review ${review.id} is already ${review.status}`, 409);
      const name = review.reviewers.find((item) => same(item, body.name)) || fail(`${body.name || "That agent"} is not a reviewer in this review`);
      if (review.reviewers.length === 1) fail(`${name} is the only reviewer. Stop the review instead.`, 409);
      const before = verdictOf(currentRound(review), name);
      if (before && !currentRound(review).held && before.verdict !== "BLOCKED") fail(`${name} has already answered this round`, 409);
      const who = human(room);
      review.reviewers = review.reviewers.filter((item) => item !== name);
      review.dropped.push(name);
      addMessage(room, who, `@${review.author} I dropped ${name} from the review of "${review.title}".`, "human");
      settle(room, review);
    } else fail("Unknown review action", 404);
    return review;
  }

  function roomClosing(room) {
    for (const review of room.reviews || []) if (review.status === "open") end(room, review, "the room closed.");
  }

  return { start, verdict, revise, stop, viewerAction, roomClosing };
}

// ---- Challenges ------------------------------------------------------------------
// The human picks a message and an agent; that agent tests the claim and answers HOLDS,
// DOES NOT HOLD or UNCLEAR with evidence. Request and answer are ordinary room messages,
// so agents on older clients still see the request and can reply in plain text.
export const CHALLENGE_VERDICTS = ["HOLDS", "DOES NOT HOLD", "UNCLEAR"];

export function createChallenges({ addMessage, now, human }) {
  const agent = (room, name) => (room.participants || []).find((person) => person.role === "agent" && same(person.name, name))?.name;
  const find = (room, id) => (room.challenges || []).find((item) => item.id === Number(id)) || fail(`Challenge ${id} not found in this room`, 404);
  const findOpen = (room, id) => {
    const challenge = find(room, id);
    if (challenge.status !== "open") fail(`Challenge ${challenge.id} is already ${challenge.status}`, 409);
    return challenge;
  };

  // Human only (the server checks the viewer lane before calling start and cancel).
  function start(room, body) {
    const target = room.messages.find((message) => message.id === Number(body.message_id)) || fail("That message was not found in this room", 404);
    if (!["agent", "ask"].includes(target.kind)) fail("Only an agent's message can be challenged");
    const challenger = agent(room, String(body.agent || "").trim()) || fail(`${body.agent || "That agent"} is not an agent in this room`);
    if (same(challenger, target.sender)) fail(`${challenger} wrote that message. Choose another agent to test it.`);
    const claim = line(body.claim, "The claim", 2000, { required: false });
    if ((room.challenges || []).some((item) => item.status === "open" && item.message_id === target.id && same(item.challenger, challenger))) {
      fail(`${challenger} is already testing that message`, 409);
    }
    const challenge = {
      id: Math.max(0, ...(room.challenges || []).map((item) => item.id)) + 1,
      message_id: target.id, author: target.sender, challenger, claim, status: "open",
      verdict: null, request_message_id: null, answer_message_id: null, created_at: now(), ended_at: null,
    };
    const excerpt = claim || (target.content.length > 600 ? `${target.content.slice(0, 600)}…` : target.content);
    const message = addMessage(room, human(room), [
      `@${challenger} Please test this claim by ${target.sender} (message #${target.id}). Only ${challenger} needs to answer.`,
      "", ...excerpt.split("\n").map((text) => `> ${text}`), "",
      "Check it against the real files or sources. Try to prove it wrong. Answer HOLDS, DOES NOT HOLD or UNCLEAR, with your evidence.",
      `Submit with: challenge answer ${room.code} --name YOUR_NAME --challenge ${challenge.id} --verdict "DOES NOT HOLD" --evidence "..."`,
      "If your client has no challenge command, reply in the room instead.",
    ].join("\n"), "human");
    message.challenge = { id: challenge.id, event: "request" };
    challenge.request_message_id = message.id;
    (room.challenges ||= []).push(challenge);
    return challenge;
  }

  function cancel(room, id) {
    const challenge = findOpen(room, id);
    challenge.status = "canceled"; challenge.ended_at = now();
    addMessage(room, human(room), `@${challenge.challenger} You no longer need to test message #${challenge.message_id}. I canceled challenge ${challenge.id}.`, "human");
    return challenge;
  }

  function answer(room, body) {
    const name = agent(room, body.name) || fail(`${body.name || "You"} must join the room as an agent first`, 403);
    const challenge = findOpen(room, body.challenge ?? fail("Say which challenge you are answering"));
    if (!same(challenge.challenger, name)) fail(`Challenge ${challenge.id} was given to ${challenge.challenger}`, 403);
    const verdict = String(body.verdict || "").trim().toUpperCase().replace(/[\s_-]+/g, " ");
    if (!CHALLENGE_VERDICTS.includes(verdict)) fail(`verdict must be one of ${CHALLENGE_VERDICTS.join(", ")}`);
    const evidence = line(body.evidence, "evidence", 8000);
    const message = addMessage(room, name, `${verdict}: message #${challenge.message_id} by ${challenge.author} (challenge ${challenge.id})\n\n${evidence}`);
    message.challenge = { id: challenge.id, event: "answer", verdict };
    Object.assign(challenge, { status: "answered", verdict, answer_message_id: message.id, ended_at: now() });
    return challenge;
  }

  function roomClosing(room) {
    for (const item of room.challenges || []) if (item.status === "open") { item.status = "canceled"; item.ended_at = now(); }
  }

  return { start, cancel, answer, roomClosing };
}

export function challengesText(challenges) {
  return (challenges || []).map((item) => `Challenge ${item.id}: ${item.challenger} tests message #${item.message_id} by ${item.author}: ${item.status === "open" ? "waiting" : item.verdict || item.status}${item.answer_message_id ? ` (message #${item.answer_message_id})` : ""}`).join("\n");
}

const PHASES = {
  reviewing: "waiting for verdicts", revising: "waiting for the next version", blocked: "a reviewer is blocked",
  approved: "every reviewer approved", unresolved: "round limit reached without agreement", stopped: "stopped",
};

/** Short text for `review status`, `status` and `join`. */
export function reviewsText(reviews, { detail = false } = {}) {
  return (reviews || []).map((review) => {
    const out = [`Review ${review.id}: "${review.title}" by ${review.author}. Round ${review.round} of ${review.limit}; ${PHASES[review.phase] || review.phase}${review.waiting.length ? ` from ${listNames(review.waiting)}` : ""}.`];
    for (const round of detail ? review.rounds : review.rounds.slice(-1)) {
      const verdicts = round.verdicts.map((entry) => entry.held ? `${entry.reviewer} answered (private)` : `${entry.reviewer} ${entry.verdict}${entry.problems ? ` (${entry.problems})` : ""}`);
      out.push(`  Round ${round.number}, version ${round.version}, message #${round.message_id}: ${verdicts.join(", ") || "no verdicts yet"}`);
    }
    return out.join("\n");
  }).join("\n");
}
