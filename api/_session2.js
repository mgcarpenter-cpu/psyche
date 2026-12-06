// The second version of the Sussuri chat session (/chat-session?v=2), beside the first (api/_session.js).
//
// Here the model runs the conversation itself: one call writes each reply, with the whole chat in view.
// Its instructions are one page (api/_session/free.md), with the checked teaching from the step files under it.
// The code keeps only the record: the safety check on every message (unchanged), the side panel, the stage tabs.
import { claude, file, card, noEmoji, unsafe, LABELS, STAGE_NAMES, STAGE_FILES, OPEN, SAFE, MODELS } from "./_session.js";

const ITEMS = { 1: ["d1", "d2", "d3", "d4", "d5"], 2: ["u1", "u2", "uh", "u3", "u4", "u5"], 3: ["h1", "h2", "h3", "h4", "h5"], 4: ["p1", "p2"] };
const UYOURS = ITEMS[2].map((u) => u + ".yours"), USUM = ITEMS[2].map((u) => u + ".summary");
// what each stage has to have found before the next one opens
const NEED = {
  0: ["brought"],
  1: ITEMS[1].map((d) => d + ".ask"),
  2: [...UYOURS, "uh.extra"],
  3: ["h1.ask", "h2.gives", "h2.under", "h3.cost", "h3.place", "h3.feel", "h4.holding", "h5.choice", "antidote.line"],
  4: ["p1.notice", "p2.when", "p2.line"]
};
const KEYS = [...NEED[0], ...NEED[1], ...NEED[2], ...USUM, ...NEED[3], "antidote.short", ...NEED[4]];
const stageOfKey = (k) => [0, 1, 2, 3, 4].find((n) => NEED[n].includes(k)) ?? (k === "antidote.short" ? 3 : 2);
const ALL = Object.values(ITEMS).flat();
const names = () => {
  const out = ["brought: what they would like to look at, at the very start"];
  for (const k of KEYS) {
    if (LABELS[k]) out.push(k + ": " + LABELS[k]);
    else if (/\.yours$/.test(k)) out.push(k + ": \"" + card(k.split(".")[0]).head.title + "\" as the member recognises it, in their own words, 10 words at most");
    else if (/\.summary$/.test(k)) out.push(k + ": the point of \"" + card(k.split(".")[0]).head.title + "\" as it applies to them, one line of 12 words at most");
  }
  out.push("antidote.line: the antidote as you named it to them, one line", "antidote.short: the antidote in 12 words at most");
  return out.join("\n");
};

// the checked teaching, gathered from the step files
function teaching() {
  const t = ["CHECKED TEACHING", "", "Stage 2, Understand, in this order:"];
  for (const u of ITEMS[2]) { const c = card(u); t.push(c.head.title + " (" + u + ")\n" + c.sec.checked + (c.head.note ? "\nNote: " + c.head.note : "")); }
  t.push("", "Stage 3, The hold:");
  for (const h of ITEMS[3]) { const c = card(h); t.push(c.head.title + " (" + h + ")\n" + c.sec.card); }
  t.push("", "The antidote:\n" + file("stage-3-hold.md").sec.antidote);
  t.push("", "Stage 4, Practise:");
  for (const p of ITEMS[4]) { const c = card(p); t.push(c.head.title + " (" + p + ")\n" + c.sec.card + (c.head.practice ? "\nThe line they agree ends: \"I will " + c.head.practice + ".\"" : "")); }
  return t.join("\n");
}

const str = { type: "string" };
const REPLY = {
  type: "object", additionalProperties: false, required: ["reply", "on", "found", "score", "move_on", "stop"],
  properties: {
    reply: str, on: { type: "string", enum: [...ALL, "none"] },
    found: { type: "array", items: { type: "object", additionalProperties: false, required: ["key", "text"], properties: { key: { type: "string", enum: KEYS }, text: str } } },
    score: { type: "integer" }, move_on: { type: "boolean" }, stop: { type: "boolean" }
  }
};

const say = (S, t) => { S.log.push({ r: "s", t, s: S.on || "", at: Date.now() }); return t; };
const missing = (S, n) => NEED[n].filter((k) => !S.ans[k]).concat(n === 0 && !S.scores.start ? ["the score"] : []);

// one call: the reply, and what the side panel needs
async function write(S, L, event) {
  const F = file("free.md").sec;
  const system = F.page + "\n\n" + teaching() + "\n\n" + F.report + "\n\nThe names for `found`:\n" + names();
  const have = KEYS.filter((k) => S.ans[k]).map((k) => "- " + k + ": " + S.ans[k]).join("\n");
  const where = S.mode === "done" ? "The session is finished. Reply briefly and warmly to what they say; do not reopen the stages and add no new teaching."
    : S.stage === 0 ? "Before the stages." : "Stage " + S.stage + ", " + STAGE_NAMES[S.stage] + ".";
  const user =
    "The member's first name: " + (S.name || "not given") + "\n" +
    "WHERE THE SESSION IS: " + where + "\n" +
    (S.scores.start ? "Score at the start: " + S.scores.start + "\n" : "") +
    "WRITTEN DOWN SO FAR:\n" + (have || "(nothing yet)") + "\n" +
    (S.mode !== "done" ? "STILL TO FIND BEFORE THIS STAGE CAN END: " + (missing(S, S.stage).join(", ") || "nothing; " + (S.stage === 4 ? "ask for the score again and close" : S.stage === 1 ? "read it back, and move on once they agree" : "you may move on")) + "\n" : "") +
    "\nTHE WHOLE CONVERSATION:\n" + S.log.map((m) => (m.r === "s" ? "Sussuri: " : "Member: ") + m.t).join("\n\n") + "\n\n" +
    (event ? "WHAT HAS JUST HAPPENED: " + event + "\n\n" : "") + "Write what Sussuri says next.";
  const R = await L({ model: MODELS().write, system, user, schema: REPLY, max_tokens: 6000, effort: "medium" });
  const reply = noEmoji(String(R.reply || "")).trim();
  if (!reply) throw new Error("model gave no reply");

  for (const f of Array.isArray(R.found) ? R.found : []) {
    const t = typeof f.text === "string" ? f.text.trim().slice(0, 600) : "";
    if (!t || !KEYS.includes(f.key) || stageOfKey(f.key) > S.stage) continue;      // nothing from a stage not yet reached
    if (S.ans[f.key] && S.ans[f.key] !== t) S.changed[f.key] = true;
    S.ans[f.key] = t;
  }
  const n = R.score;
  if (n >= 1 && n <= 10 && S.mode !== "done") {
    if (S.stage === 0) S.scores.start = n;
    else if (S.stage === 4 && !missing(S, 4).length) { S.scores.end = n; S.mode = "done"; S.finished = Date.now(); }
  }
  if (R.stop && S.mode !== "done") S.stopped = { step: S.on || "", at: Date.now() };
  if (R.move_on && S.mode !== "done" && S.stage < 4) {
    const gap = missing(S, S.stage);
    if (gap.length) S.gaps.push({ step: "stage " + S.stage, q: "Moved on without: " + gap.join(", ") });   // for the review, not shown
    S.stage++;
  }
  const items = ITEMS[S.stage] || [];
  S.on = S.mode === "done" ? "" : items.includes(R.on) ? R.on : items.includes(S.on) ? S.on : items[0] || "";
  S.step = S.on || (S.mode === "done" ? "end" : "o1");
  return reply;
}

export async function begin2(name, L = claude) {
  const S = { v: 2, name: name || "", mode: "session", stage: 0, on: "", step: "o1", ans: {}, changed: {}, scores: {}, parked: [], gaps: [], paused: false, flags: 0, log: [], started: Date.now() };
  say(S, OPEN().statement);                         // the one fixed line
  const reply = say(S, await write(S, L, "The opening statement above has just been shown. Greet the member and ask what they would like to look at."));
  return { S, reply };
}

// One turn. input is { text }, { change: "d2" } (the Change button) or { resume: true }. The state passed in is left as it was.
export async function turn2(S0, input, L = claude) {
  const S = structuredClone(S0);
  if (input.resume) {
    S.paused = false; delete S.stopped;
    return { S, reply: say(S, await write(S, L, "The member has come back after a pause. Welcome them back in a line and carry on from where you were.")) };
  }
  if (input.change) {
    const key = input.change + ".ask";
    if (!S.ans[key] || S.mode !== "session") return { S, reply: "" };
    return { S, reply: say(S, await write(S, L, 'The member pressed Change on "' + LABELS[key] + '", which reads: "' + S.ans[key] + '". Ask what would be more accurate. When they tell you, record the new wording under ' + key + ", then carry on from where you were.")) };
  }
  const text = String(input.text || "").trim().slice(0, 6000);
  const risk = await unsafe(S, text, L);            // the safety check, as in the first version
  S.log.push({ r: "m", t: text, s: S.on || "", k: risk ? "safety" : "", at: Date.now() });
  if (risk) { S.paused = true; S.flags++; return { S, reply: say(S, SAFE().handover), support: true }; }
  S.paused = false; delete S.stopped;
  return { S, reply: say(S, await write(S, L)) };
}

// what the page draws: the same shape as the first version's
export function view2(S) {
  const done = S.mode === "done", stage = done ? 4 : Math.max(S.stage, 1);
  const tabs = [1, 2, 3, 4].map((n) => ({ n, name: STAGE_NAMES[n], state: done || S.stage > n ? "done" : S.stage === n ? "on" : "todo" }));
  const sfh = file(STAGE_FILES[done ? 4 : S.stage]).head, c = done ? card("end").head : S.on ? card(S.on).head : {};
  const heading = { label: sfh.label || "", title: c.title || sfh.title || "", tag: "", why: c.why || sfh.why || "" };
  const st = (has, id) => (has ? "ok" : id === S.on ? "now" : "no");
  const join = (...keys) => keys.map((k) => S.ans[k]).filter(Boolean).join(" ");
  let panel;
  if (stage === 1) {
    panel = { title: file(STAGE_FILES[1]).head.panel, boxes: ITEMS[1].map((id) => {
      const k = id + ".ask", has = !!S.ans[k];
      return { id, title: LABELS[k], state: st(has, id), text: S.ans[k] || "", changed: !!S.changed[k], canChange: has };
    }) };
  } else if (stage === 2) {
    panel = { title: file(STAGE_FILES[2]).head.panel, boxes: ITEMS[2].map((id) => {
      const h = card(id).head, has = !!S.ans[id + ".yours"];
      return { id, title: h.panel || (h.num + " " + h.title), state: st(has, id), text: has ? S.ans[id + ".summary"] || "" : "", ...(has ? { yours: id === "uh" && S.ans["uh.extra"] ? S.ans["uh.extra"] : S.ans[id + ".yours"] } : {}) };
    }) };
  } else if (stage === 3) {
    const parts = { h1: ["h1.ask"], h2: ["h2.gives", "h2.under"], h3: ["h3.cost", "h3.place", "h3.feel"], h4: ["h4.holding"], h5: ["h5.choice"] };
    panel = { title: file(STAGE_FILES[3]).head.panel, boxes: ITEMS[3].map((id) => {
      const has = parts[id].every((k) => S.ans[k]);
      return { id, title: card(id).head.num + " " + card(id).head.title, state: st(has, id), text: "", ...(has ? { yours: join(...parts[id]) } : {}) };
    }) };
  } else {
    panel = { title: file(STAGE_FILES[4]).head.panel, boxes: [
      { id: "antidote", title: "Your antidote", state: "ok", text: S.ans["antidote.short"] || S.ans["antidote.line"] || "" },
      { id: "p1", title: "1 Try it once now", state: st(!!S.ans["p1.notice"], "p1"), text: S.ans["p1.notice"] || "" },
      { id: "p2", title: "2 When it hits", state: st(!!S.ans["p2.line"], "p2"), text: S.ans["p2.line"] || "" }
    ] };
  }
  const ph = file(STAGE_FILES[stage]).head;
  panel.foot = ph.foot || ""; panel.now = ph.nowtext || ""; panel.next = ph.nexttext || "";
  panel.done = panel.boxes.filter((b) => b.state === "ok" && b.id !== "antidote").length;
  panel.of = panel.boxes.filter((b) => b.id !== "antidote").length;
  return { stage: done ? 5 : S.stage, step: S.step, mode: S.mode, tabs, heading, panel, pin: null, paused: !!S.paused, done, stopped: !!S.stopped && !done, scores: S.scores };
}
