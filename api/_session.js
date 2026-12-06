// The Sussuri chat session (test page /chat-session): the engine.
//
// The code holds the order of the session. The model only writes the reply for the step it is given,
// so the chat cannot run off course. Every word Sussuri is told, and every fixed line it says, is in
// the plain files under api/_session/ (see the README there). Wording is tuned there, not here.
//
// On each member message, in this order:
//   1. safety check     its own small call; if it triggers, the handover replaces everything below
//   2. read             what the message is (answer, question, change a box, stop), as structured data
//   3. update the state fill or change a box; the step moves on only when its own condition is met
//   4. fetch the card   only the checked content and instructions for the current step
//   5. write the reply  the model sees the core rules, this stage's instructions, this card and the state
//
// Models are settings (Vercel env vars), so the same saved chats can be tried on cheaper models:
//   SESSION_MODEL         writes replies and cards   (default claude-fable-5-2)
//   SESSION_READ_MODEL    reads each message         (default claude-sonnet-5-5)
//   SESSION_SAFETY_MODEL  the safety check           (default claude-haiku-5-5)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- the wording files
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIRS = [path.join(HERE, "_session"), path.join(process.cwd(), "api", "_session")];
const files = {};
function file(name) {
  if (files[name]) return files[name];
  let text = null;
  for (const d of DIRS) { try { text = fs.readFileSync(path.join(d, name), "utf8"); break; } catch (e) {} }
  if (text == null) throw new Error("Missing wording file: " + name);
  // `name: value` lines at the top, then sections that start with `== name ==`
  const out = { head: {}, sec: {}, all: text.trim() };
  let cur = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^==\s*(.+?)\s*==\s*$/);
    if (m) { cur = m[1]; out.sec[cur] = ""; continue; }
    if (cur) out.sec[cur] += line + "\n";
    else { const h = line.match(/^([a-z]+):\s*(.*)$/); if (h) out.head[h[1]] = h[2].trim(); }
  }
  for (const k in out.sec) out.sec[k] = out.sec[k].trim();
  return (files[name] = out);
}
const fill = (t, vars) => String(t || "").replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? vars[k] : m));
const OPEN = () => file("opening.md").sec;
const SAFE = () => file("safety.md").sec;

// ---------------------------------------------------------------- the order of the session
export const STAGE_NAMES = ["", "Describe", "Understand", "The hold", "Practise"];
const STAGE_FILES = ["stage-0-start.md", "stage-1-describe.md", "stage-2-understand.md", "stage-3-hold.md", "stage-4-practise.md"];
const U = ["recognise", "sayback", "door", "goon"];
const STEPS = [
  { id: "o1", stage: 0, phases: ["what"] },
  { id: "o2", stage: 0, phases: ["score"] },
  { id: "d1", stage: 1, phases: ["ask"] }, { id: "d2", stage: 1, phases: ["ask"] }, { id: "d3", stage: 1, phases: ["ask"] },
  { id: "d4", stage: 1, phases: ["ask"] }, { id: "d5", stage: 1, phases: ["ask"] },
  { id: "d6", stage: 1, phases: ["confirm"] },
  { id: "u1", stage: 2, phases: U }, { id: "u2", stage: 2, phases: U },
  { id: "uh", stage: 2, phases: ["recognise", "sayback", "extra", "door", "goon"] },
  { id: "u3", stage: 2, phases: U }, { id: "u4", stage: 2, phases: U }, { id: "u5", stage: 2, phases: U },
  { id: "h1", stage: 3, phases: ["ask"] },
  { id: "h2", stage: 3, phases: ["gives", "under"] },
  { id: "h3", stage: 3, phases: ["cost", "place", "feel"] },
  { id: "h4", stage: 3, phases: ["holding"] },
  { id: "h5", stage: 3, phases: ["choice"] },
  { id: "p1", stage: 4, phases: ["bring", "notice"] },
  { id: "p2", stage: 4, phases: ["when", "line"] },
  { id: "c1", stage: 4, phases: ["score"] },
  { id: "end", stage: 5, phases: ["open"] }
];
const MAX_DIG = 4, MAX_DIG_LATER = 3;   // follow-ups on one thing: in Describe, and in the later stages
const at = (id) => STEPS.findIndex((s) => s.id === id);
const stepOf = (S) => STEPS[at(S.step)];
const phaseOf = (S) => stepOf(S).phases[S.phase];
const card = (id) => file("steps/" + id + ".md");
const stageFile = (S) => file(STAGE_FILES[Math.min(stepOf(S).stage, 4)]);
// what each saved answer is called when the model is shown the state
const LABELS = {
  "d1.ask": "What's going on", "d2.ask": "How it feels", "d3.ask": "How you see it", "d4.ask": "What you tell yourself",
  "d5.ask": "Where your mind runs with it", "uh.extra": "What you push away, and what you reach for",
  "h1.ask": "Where you stay", "h2.gives": "What it gives you", "h2.under": "What you would be left facing",
  "h3.cost": "What staying in it costs", "h3.place": "What you would feel in its place", "h3.feel": "What that feeling is like",
  "h4.holding": "What you're holding", "h5.choice": "The choice", "p1.notice": "What you noticed in the practice",
  "p2.when": "When it usually hits", "p2.line": "Your line for when it hits"
};

// ---------------------------------------------------------------- the model calls
const MODELS = () => ({
  write: process.env.SESSION_MODEL || "claude-fable-5-2",
  read: process.env.SESSION_READ_MODEL || "claude-sonnet-5-5",
  safety: process.env.SESSION_SAFETY_MODEL || "claude-haiku-5-5"
});
const noEmoji = (t) => t.replace(/(?![©®™])[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, "").replace(/[ \t]{2,}/g, " ");

// One call to Claude. With a schema it gives back the parsed object; without, the text.
export async function claude({ model, system, user, schema, max_tokens = 3000, effort = "low" }) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error("API key not configured");
  const base = { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" };
  const post = (body, headers) => fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
  const messages = [{ role: "user", content: user }];
  const body = { model, max_tokens, system, messages, output_config: { effort } };
  const headers = { ...base };
  if (schema) body.output_config.format = { type: "json_schema", schema };
  // the newest models can decline a request; this lets the API hand a declined one to its fallback model
  if (/^claude-(fable|opus-5|sonnet-5-5)/.test(model)) { headers["anthropic-beta"] = "server-side-fallback-2026-07-01"; body.fallbacks = "default"; }
  let r = await post(body, headers);
  if (r.status === 400) {
    // an option this model does not take: once more, plain, asking for the JSON in words
    console.error("session: model call refused an option", model, (await r.text()).slice(0, 300));
    const sys = schema ? system + "\n\nReply with one JSON object only, no other text, with exactly these keys: " + JSON.stringify(schema.properties) : system;
    r = await post({ model, max_tokens, system: sys, messages }, base);
  }
  if (!r.ok) throw new Error("model call failed " + r.status + " " + (await r.text()).slice(0, 300));
  const d = await r.json();
  if (d.stop_reason === "refusal") throw new Error("model declined");
  const text = (d.content || []).filter((p) => p && p.type === "text").map((p) => p.text).join("").trim();
  if (!text) throw new Error("model gave no text");
  if (!schema) return noEmoji(text);
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  return JSON.parse(a >= 0 && b > a ? text.slice(a, b + 1) : text);
}

const obj = (props) => ({ type: "object", properties: props, required: Object.keys(props), additionalProperties: false });
const str = { type: "string" }, bool = { type: "boolean" }, pick = (...v) => ({ type: "string", enum: v });
const READ = obj({
  kind: pick("answer", "question", "change", "stop", "other"), text: str, bare: bool, agrees: pick("yes", "no", "unclear"),
  dont_know: bool, nothing_more: bool, harsh: bool, about: pick("this", "later", "outside", "none"),
  box: pick("d1", "d2", "d3", "d4", "d5", "none"), score: { type: "integer" },
  sort: pick("pattern", "practical", "trivial", "cultivate", "loss", "none"), wants_session: bool, enough: bool
});
const CARD = obj({ general: str, for_you: str, summary: str, yours: str, question: str });
const ANTIDOTE = obj({ line: str, short: str });
const RISK = obj({ risk: bool });

// ---------------------------------------------------------------- what the model is shown
const lastSaid = (S) => { for (let i = S.log.length - 1; i >= 0; i--) if (S.log[i].r === "s") return S.log[i].t; return ""; };
function recent(S, n) {
  return S.log.slice(-n).map((m) => (m.r === "s" ? "Sussuri: " : "Member: ") + m.t).join("\n");
}
function said(S) {
  const lines = Object.keys(LABELS).filter((k) => S.ans[k]).map((k) => "- " + LABELS[k] + ": " + S.ans[k]);
  if (S.brought) lines.unshift("- What they brought, at the very start: " + S.brought);
  if (S.sort === "cultivate") lines.push("- They came wanting to cultivate something. The session runs on what gets in the way of it.");
  if (S.antidote) lines.push("- The antidote named for them: " + S.antidote.line);
  return lines.length ? lines.join("\n") : "(nothing yet)";
}
function where(S) {
  const st = stepOf(S), c = st.stage >= 1 && st.stage <= 4 ? card(st.id).head : {};
  return (STAGE_NAMES[st.stage] ? 'Stage "' + STAGE_NAMES[st.stage] + '"' : "The start of the session") + (c.title ? ', step "' + c.title + '"' + (c.tag ? " (" + c.tag + ")" : "") : "");
}
function cardText(S) {
  const st = stepOf(S); if (st.stage < 2 || st.stage > 4 || st.id === "c1") return "";
  const c = card(st.id), made = S.cards[st.id];
  let t = "";
  if (c.sec.checked) t += "CHECKED CONTENT FOR THIS STEP (the only source for teaching claims):\n" + c.sec.checked + "\n\n";
  if (made) t += "THE CARD PINNED ON SCREEN (do not repeat it):\n" + made.general + "\n" + made.for_you + "\n\n";
  if (c.sec.card) t += "THE CARD PINNED ON SCREEN (checked content; do not repeat it):\n" + c.sec.card + "\n\n";
  return t;
}
// step 5: write the reply
async function write(S, L, directive, opens) {
  const system = file("core.md").all + "\n\n" + (stageFile(S).sec.rules || "");
  const user =
    "WHERE WE ARE: " + where(S) + "\n\n" +
    "WHAT THE MEMBER HAS SAID SO FAR (their own words):\n" + said(S) + "\n\n" +
    cardText(S) +
    "RECENT CONVERSATION:\n" + recent(S, 8) + "\n\n" +
    (opens ? "THE REPLY ALREADY OPENS WITH THESE WORDS, written by the system. Do not repeat them; carry on from them:\n" + opens + "\n\n" : "") +
    "WHAT THIS REPLY MUST DO:\n" + directive + "\n\n" +
    "Write only the words Sussuri says next.";
  const out = await L({ model: MODELS().write, system, user });
  return opens ? opens + "\n\n" + out : out;
}
// step 2: read the message
async function read(S, text, L) {
  const st = stepOf(S), ph = phaseOf(S);
  const hint = st.stage >= 1 && st.stage <= 4 && st.id !== "c1" ? card(st.id).sec[ph + ".read"] : "";
  const needs = !S.changing && S.mode === "session" && st.stage >= 1 && st.stage <= 4 && st.id !== "c1" ? card(st.id).sec[ph + ".enough"] || "" : "";
  const part = needs && S.part ? S.part[st.id + "." + ph] || "" : "";
  const boxes = ["d1", "d2", "d3", "d4", "d5"].filter((b) => S.ans[b + ".ask"]).map((b) => b + " " + LABELS[b + ".ask"] + ": " + S.ans[b + ".ask"]).join("\n");
  const user =
    "Where the session is: " + (S.mode === "chat" ? "ordinary chat, outside the guided session" : where(S)) + "\n" +
    'Sussuri just said: "' + lastSaid(S) + '"\n' +
    "Note on how to write the text for this step: " + (S.changing ? "The new wording for the box, in their words." : hint || "none") + "\n" +
    "What the box needs before the session moves on: " + (needs || "none") + "\n" +
    "Already gathered for this box: " + (part || "(nothing)") + "\n" +
    "Sort what they have brought: " + (S.step === "o1" && S.mode === "session" ? "yes" : "no") + "\n" +
    "Boxes filled so far:\n" + (boxes || "(none)") + "\n\n" +
    'The member\'s message: "' + text + '"';
  const R = await L({ model: MODELS().read, system: file("read.md").all, user, schema: READ, max_tokens: 2000 });
  R.text = typeof R.text === "string" ? R.text.trim().slice(0, 600) : "";
  return R;
}
// step 1: the safety check. If the call fails, the plain word list stands in for it.
async function unsafe(S, text, L) {
  try {
    const user = "Recent conversation, for context only:\n" + recent(S, 4) + '\n\nThe latest message from the member: "' + text + '"';
    const r = await L({ model: MODELS().safety, system: SAFE().check, user, schema: RISK, max_tokens: 1000 });
    return r.risk === true;
  } catch (e) {
    console.error("session: safety call failed, using the word list", String(e).slice(0, 200));
    const t = text.toLowerCase();
    return SAFE().keywords.split(",").map((w) => w.trim()).filter(Boolean).some((w) => t.includes(w));
  }
}

// ---------------------------------------------------------------- the state
const say = (S, t) => { S.log.push({ r: "s", t, s: S.step, p: phaseOf(S), at: Date.now() }); return t; };
export function begin(name) {
  const S = {
    v: 1, name: name || "", mode: "session", step: "o1", phase: 0,
    ans: {}, cards: {}, changed: {}, scores: {}, parked: [], gaps: [],
    follow: 0, pending: null, changing: null, paused: false, flags: 0, log: [], started: Date.now()
  };
  say(S, OPEN().statement);                         // the opening statement stands on its own, above the first question
  const reply = say(S, OPEN().what);
  return { S, reply };
}

// One turn. input is { text } (a member message), { change: "d2" } (the Change button) or { resume: true }.
// Gives back a new state; the one passed in is left as it was, so a failed turn changes nothing.
export async function turn(S0, input, L = claude) {
  const S = structuredClone(S0);
  if (input.resume) {
    S.paused = false; delete S.stopped;
    const o = OPEN(), fixed = { o1: o.what, o2: o.score, c1: o["end.score"] }[S.step];
    if (S.mode === "session" && fixed) return { S, reply: say(S, SAFE().resume + "\n\n" + fixed) };
    const reply = S.mode === "session" && stepOf(S).stage >= 1 && stepOf(S).stage <= 4 && S.step !== "c1"
      ? await write(S, L, resumeDirective(S), SAFE().resume) : SAFE().resume;
    return { S, reply: say(S, reply) };
  }
  if (input.change) {
    const key = input.change + ".ask";
    if (!S.ans[key] || S.mode !== "session") return { S, reply: "" };
    S.changing = { key, at: "ask" };
    const reply = fill(file("stage-1-describe.md").sec["change.ask"], { title: LABELS[key], text: S.ans[key] });
    return { S, reply: say(S, reply) };
  }
  const text = String(input.text || "").trim().slice(0, 6000);
  const [risk, R] = await Promise.all([unsafe(S, text, L), read(S, text, L)]);
  S.log.push({ r: "m", t: text, s: S.step, p: phaseOf(S), k: risk ? "safety" : R.kind, at: Date.now() });
  if (risk) {
    S.paused = true; S.flags++;
    return { S, reply: say(S, SAFE().handover), support: true };
  }
  S.paused = false;
  const reply = await route(S, R, text, L);
  return { S, reply: say(S, reply) };
}

function resumeDirective(S) {
  if (S.step === "d6") return card("d6").sec.confirm;
  const st = stepOf(S), ph = phaseOf(S), own = card(st.id).sec[ph] || stageFile(S).sec[ph] || "";
  return (stageFile(S).sec.resume || "") + (own ? "\n\nWhat was being asked:\n" + own : "");
}
function laterStages(S) {
  const n = stepOf(S).stage;
  return n <= 2 ? "The hold (what keeps you stuck) or Practise (what to do about it), whichever fits the question" : "Practise, the next stage";
}

// steps 3 to 5
async function route(S, R, text, L) {
  const o = OPEN(), sf = () => stageFile(S).sec;
  if (S.mode === "done") return write(S, L, file("stage-0-start.md").sec.after);
  if (S.mode === "chat") {
    if (R.wants_session) { S.mode = "session"; S.step = "o1"; S.phase = 0; return o.what; }
    return write(S, L, file("stage-0-start.md").sec.chat);
  }
  if (R.kind === "stop") { S.stopped = { step: S.step, at: Date.now() }; return o.stop; }

  // the very start: what they brought, sorted
  if (S.step === "o1") {
    if (!R.text && R.sort === "none") return o.what;
    S.brought = R.text || text.slice(0, 600); S.sort = R.sort;
    S.step = "o2"; return o.score;                 // the score is asked first; sorting what they brought comes after it
  }
  if (S.step === "o2" || S.step === "c1") {
    const n = R.score;
    if (!(n >= 1 && n <= 10)) return o["score.again"];
    if (S.step === "o2") {
      S.scores.start = n;
      // sorted: only a pattern (or something to cultivate, as a stopgap) starts the session
      if (S.sort === "practical") { S.mode = "chat"; S.step = "o1"; return write(S, L, sf().practical); }
      if (S.sort === "trivial") { S.step = "o1"; return write(S, L, sf().trivial); }
      if (S.sort === "loss") { S.mode = "chat"; S.step = "o1"; return o.loss; }
      S.step = "d1"; S.phase = 0;
      const opens = (S.sort === "cultivate" ? o.cultivate + "\n\n" : "") + sf().intro;
      return write(S, L, card("d1").sec.ask, opens);
    }
    S.scores.end = n; S.step = "end"; S.phase = 0; S.mode = "done"; S.finished = Date.now();
    return fill(o.end, { start: S.scores.start, end: n });
  }

  // a box is being changed by talking it through
  const D = file("stage-1-describe.md").sec;
  if (S.changing) {
    const c = S.changing;
    if (c.at === "confirm" && R.agrees === "yes" && R.kind !== "change") { S.changing = null; return write(S, L, resumeDirective(S)); }
    if (R.text) { S.ans[c.key] = R.text; S.changed[c.key] = true; c.at = "confirm"; return fill(D["change.done"], { text: R.text }); }
    c.at = "ask"; return fill(D["change.ask"], { title: LABELS[c.key], text: S.ans[c.key] });
  }
  if (R.kind === "change") {
    const key = R.box !== "none" && S.ans[R.box + ".ask"] ? R.box + ".ask" : S.last;
    if (key && S.ans[key]) {
      if (R.text) { S.ans[key] = R.text; S.changed[key] = true; S.changing = { key, at: "confirm" }; return fill(D["change.done"], { text: R.text }); }
      S.changing = { key, at: "ask" }; return fill(D["change.ask"], { title: LABELS[key], text: S.ans[key] });
    }
    return write(S, L, D["change.which"]);
  }

  // "Does that answer it?" and "Shall we go on to the next one?" are waiting for a yes or no
  if (S.pending) {
    const p = S.pending; S.pending = null;
    if (p === "park") {
      if (R.agrees === "yes") { S.parked.push({ step: S.step, what: "Card parked after two follow-ups, to come back to." }); return nextStep(S, L, []); }
      S.follow = 0; return write(S, L, sf()["not.yet"]);
    }
    if (R.kind === "answer" || R.kind === "other") {
      if (R.agrees === "no") return write(S, L, sf()["not.yet"]);
      if (phaseOf(S) === "door") { S.phase++; return sf().goon; }
      return write(S, L, resumeDirective(S));
    }
  }

  if (R.kind === "question") {
    const stage = stepOf(S).stage;
    if (stage === 1) return write(S, L, D.question + "\n\nThe current question:\n" + (card(S.step).sec[phaseOf(S)] || ""));
    if (R.about === "later") { S.parked.push({ step: S.step, q: text }); return write(S, L, fill(sf()["question.later"], { later: laterStages(S) })); }
    if (R.about === "this") {
      if (stage === 2 && S.follow >= 2) { S.pending = "park"; return write(S, L, sf().park); }
      S.follow++; S.pending = "q"; return write(S, L, sf()["question.this"]);
    }
    S.gaps.push({ step: S.step, q: text }); return write(S, L, sf()["question.outside"]);
  }
  // off onto something else while a question is waiting: note it, say we'll come to it, and ask again
  const asked = card(S.step).sec, ph = phaseOf(S);
  if (R.kind === "other" && !R.bare && sf().offtrack && asked[ph + ".read"]) {
    S.parked.push({ step: S.step, what: text.slice(0, 300) });
    return write(S, L, sf().offtrack + "\n\nWhat was being asked:\n" + (asked[ph] || ""));
  }
  return answer(S, R, text, L);
}

// an answer to the current step: save it, and move on only if the step's own condition is met
async function answer(S, R, text, L) {
  const st = stepOf(S), ph = phaseOf(S), key = st.id + "." + ph, sf = stageFile(S).sec, c = card(st.id).sec;
  const opens = [];
  const save = (t) => { S.ans[key] = t; S.last = key; if (sf.readback && key !== "p2.when") opens.push(fill(sf.readback, { text: t })); };
  const kind = R.harsh && sf.kind ? sf.kind + "\n\n" : "";
  const go = (i) => { S.phase = i; return enterPhase(S, L, opens, kind); };

  if (ph === "confirm") {
    if (R.agrees === "yes") return nextStep(S, L, opens);
    return write(S, L, c["confirm.no"]);
  }
  if (ph === "recognise") {
    if (R.agrees === "no") { S.follow++; S.pending = "q"; return write(S, L, sf["door.reply"]); }
    return go(R.bare || !R.text ? 1 : 2);          // a bare yes: ask them to say it back; otherwise past that
  }
  if (ph === "sayback") return go(S.phase + 1);
  if (ph === "door") {
    if (R.nothing_more || R.bare || !R.text) { S.phase++; return sf.goon; }   // happy with the card: check before moving on
    if (S.follow >= 2) { S.pending = "park"; return write(S, L, sf.park); }
    S.follow++; S.pending = "q"; return write(S, L, sf["door.reply"]);
  }
  if (ph === "goon") {
    if (R.agrees === "yes" || (R.bare && R.agrees !== "no")) return nextStep(S, L, opens);
    S.phase--;                                      // not ready: back to the open door on this card
    if (R.agrees === "no" && !R.text) return write(S, L, sf["not.yet"]);
    if (S.follow >= 2) { S.pending = "park"; return write(S, L, sf.park); }
    S.follow++; S.pending = "q"; return write(S, L, sf["door.reply"]);
  }
  if (ph === "bring") return go(S.phase + 1);
  if (ph === "line") {
    if (R.agrees === "no" && !R.text) return write(S, L, sf.nudge);
    S.ans[key] = /^when\b/i.test(R.text) ? R.text : S.line; S.last = key;
    return nextStep(S, L, opens);
  }
  // a step that says what it needs: stay with it, asking further, until that is there (a few follow-ups at most)
  if (c[ph + ".enough"]) {
    S.part = S.part || {}; S.dig = S.dig || {};
    const had = S.part[key] || "", n = S.dig[key] || 0, got = R.text && !R.bare ? R.text : "";
    if (got && !R.enough && !R.dont_know && n < (st.stage === 1 ? MAX_DIG : MAX_DIG_LATER)) {
      S.part[key] = got; S.dig[key] = n + 1;
      return write(S, L, kind + sf.dig + "\n\nWhat was asked:\n" + (c[ph] || "") + "\n\nWhat this answer needs:\n" + c[ph + ".enough"] + "\n\nGathered for it so far, in their words:\n" + got);
    }
    if (had) { R.text = got || had; R.bare = false; delete S.part[key]; }   // done digging: what was gathered is what gets written
  }
  // a step that writes the answer down
  if (R.text && !(R.bare && ph !== "feel")) save(R.text);
  else if (R.dont_know && st.stage === 3) { S.ans[key] = "I don't know."; S.last = key; opens.push(sf.dontknow); }
  else if (ph === "feel") { /* they brought the feeling up and had nothing to add */ }
  else return write(S, L, kind + sf.nudge + "\n\nThe question:\n" + (c[ph] || ""));
  return S.phase + 1 < st.phases.length ? go(S.phase + 1) : nextStep(S, L, opens, kind);
}

// the next reply inside the same step
async function enterPhase(S, L, opens, kind) {
  const st = stepOf(S), ph = phaseOf(S), c = card(st.id).sec, sf = stageFile(S).sec;
  let d = c[ph] || sf[ph] || "";
  if (st.id === "p2" && ph === "line") {
    S.line = "When " + S.ans["p2.when"].replace(/[.\s]+$/, "") + ", I will " + card("p2").head.practice + ".";
    d = fill(d, { line: S.line });
  }
  return write(S, L, (kind || "") + d, opens.join("\n\n"));
}

// the step is finished: only here does the session move to the next step
async function nextStep(S, L, opens, kind) {
  const from = stepOf(S);
  S.step = STEPS[at(S.step) + 1].id; S.phase = 0; S.follow = 0; S.pending = null;
  const st = stepOf(S), sf = stageFile(S).sec;
  if (st.stage !== from.stage && sf.intro && st.id !== "c1") opens.push(sf.intro);

  if (st.stage === 2) {
    // a new Understand card: written from the checked content and the member's own answers
    const c = card(st.id);
    const user = "WHAT THE MEMBER HAS SAID SO FAR (their own words):\n" + said(S) + "\n\n" +
      "THE STEP: " + c.head.title + "\n\nCHECKED CONTENT FOR THIS STEP (the only source):\n" + c.sec.checked + "\n\n" + sf.card;
    const made = await L({ model: MODELS().write, system: file("core.md").all + "\n\n" + sf.rules, user, schema: CARD, max_tokens: 3000 });
    S.cards[st.id] = { general: noEmoji(made.general || ""), for_you: noEmoji(made.for_you || ""), summary: made.summary || "", yours: made.yours || "" };
    opens.push(noEmoji(made.question || ""));
    return opens.join("\n\n");
  }
  if (st.id === "p1") {
    // The hold is done: the antidote is named in one line, then Practise begins
    const h = file("stage-3-hold.md").sec;
    const made = await L({ model: MODELS().write, system: file("core.md").all, user: "WHAT THE MEMBER HAS SAID SO FAR (their own words):\n" + said(S) + "\n\n" + h.antidote, schema: ANTIDOTE, max_tokens: 3000 });
    S.antidote = { line: noEmoji(made.line || ""), short: made.short || "" };
    opens.splice(opens.length - 1, 0, S.antidote.line);     // before the Practise intro
  }
  if (st.id === "c1") { opens.push(OPEN()["end.score"]); return opens.join("\n\n"); }
  return enterPhase(S, L, opens, kind);
}

// ---------------------------------------------------------------- what the page draws
export function view(S) {
  const st = stepOf(S), stage = Math.min(st.stage, 4), i = at(S.step);
  const c = st.stage >= 1 ? card(st.id).head : {}, sfh = file(STAGE_FILES[stage]).head;
  const done = S.mode === "done";
  const tabs = [1, 2, 3, 4].map((n) => ({ n, name: STAGE_NAMES[n], state: done || st.stage > n ? "done" : st.stage === n ? "on" : "todo" }));
  let heading = { label: c.label || sfh.label || "", title: c.title || sfh.title || "", tag: c.tag || "", why: c.why || sfh.why || "" };
  if (S.changing) heading = { label: "Changing", title: LABELS[S.changing.key], tag: "", why: "You asked to change this. Sussuri asks, you answer, and it rewrites the box." };
  if (S.mode === "chat") heading = { label: "Chat", title: "Ordinary chat", tag: "", why: "Outside the guided session. Say so if you would like to start it." };

  const box = (id, title, text, extra) => {
    const j = at(id), state = j < i || done ? "ok" : j === i ? "now" : "no";
    return { id, title, state, text: state === "ok" ? text : "", ...(state === "ok" ? extra : {}) };
  };
  const join = (...keys) => keys.map((k) => S.ans[k]).filter(Boolean).join(" ");
  let panel;
  if (stage <= 1) {
    panel = { title: file(STAGE_FILES[1]).head.panel, boxes: ["d1", "d2", "d3", "d4", "d5"].map((id) => {
      const k = id + ".ask", has = !!S.ans[k];
      return { id, title: LABELS[k], state: has ? "ok" : id === S.step ? "now" : "no", text: S.ans[k] || "", changed: !!S.changed[k], canChange: has && !S.changing };
    }) };
  } else if (stage === 2) {
    panel = { title: sfh.panel, boxes: ["u1", "u2", "uh", "u3", "u4", "u5"].map((id) => {
      const h = card(id).head, m = S.cards[id] || {};
      return box(id, h.panel || (h.num + " " + h.title), m.summary, { yours: id === "uh" && S.ans["uh.extra"] ? S.ans["uh.extra"] : m.yours });
    }) };
  } else if (stage === 3) {
    const parts = { h1: ["h1.ask"], h2: ["h2.gives", "h2.under"], h3: ["h3.cost", "h3.place", "h3.feel"], h4: ["h4.holding"], h5: ["h5.choice"] };
    panel = { title: sfh.panel, boxes: Object.keys(parts).map((id) => box(id, card(id).head.num + " " + card(id).head.title, "", { yours: join(...parts[id]) })) };
  } else {
    panel = { title: sfh.panel, boxes: [
      { id: "antidote", title: "Your antidote", state: "ok", text: S.antidote ? S.antidote.short || S.antidote.line : "" },
      box("p1", "1 Try it once now", S.ans["p1.notice"] || "Done once, here."),
      box("p2", "2 When it hits", S.ans["p2.line"] || "")
    ] };
  }
  const ph = file(STAGE_FILES[Math.max(stage, 1)]).head;
  panel.foot = ph.foot || ""; panel.now = ph.nowtext || ""; panel.next = ph.nexttext || "";
  panel.done = panel.boxes.filter((b) => b.state === "ok" && b.id !== "antidote").length;
  panel.of = panel.boxes.filter((b) => b.id !== "antidote").length;

  let pin = null;
  if (S.mode === "session" && !done) {
    if (st.stage === 2 && S.cards[st.id]) pin = { num: c.num || "", title: c.title, general: S.cards[st.id].general, for_you: S.cards[st.id].for_you };
    else if ((st.stage === 3 || st.stage === 4) && card(st.id).sec.card) pin = { num: c.num || "", title: c.title, text: card(st.id).sec.card };
  }
  return { stage: st.stage, step: S.step, mode: S.mode, tabs, heading, panel, pin, paused: !!S.paused, done, stopped: !!S.stopped && !done, scores: S.scores };
}

// the fixed words the page itself shows
export function words() {
  const f = file("feedback.md").sec;
  return { paused: SAFE().paused, feedback: [f.q1, f.q2, f.q3, f.q4], share: f.share, thanks: f.thanks, intro: f.intro };
}

// shared with the plan-led version of the session (api/_session2.js)
export { file, card, noEmoji, unsafe, LABELS, STAGE_FILES, OPEN, SAFE, MODELS };
