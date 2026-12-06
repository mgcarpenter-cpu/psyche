// The private test page (/try): a few of Mark's friends try the new chat prompt (version 4).
// One function does everything for the page, and every request must carry the passcode:
//   enter     checks the passcode
//   chat      one turn of the test chat: counts it against the limits, then answers through the
//             same code as the main Chat (api/chat.js), with the version 4 prompt
//   feedback  saves the feedback answers; the chat itself only when the person ticked the box
//   list      Mark's feedback page: everything saved, newest first
//
// Required Vercel env vars:
//   TRY_PASSCODE               the passcode Mark chose (the page does nothing without it)
//   SUPABASE_SERVICE_ROLE_KEY  already set
//   ANTHROPIC_API_KEY          already set (used by api/chat.js)
// Database: run supabase/try.sql once.
import crypto from "node:crypto";
import chat from "./chat.js";
import { SUPABASE_URL } from "./_gifts.js";
import { TRY_PROMPT } from "./_try-prompt.js";
import { begin, turn, view as view1, words } from "./_session.js";
import { begin2, turn2, view2 } from "./_session2.js";
const view = (S) => (S.v === 2 ? view2(S) : view1(S));   // the second version of the session keeps its own record

export const config = { maxDuration: 60 };

const PER_CHAT = 60;    // messages from the person in one conversation
const PER_DAY = 300;    // messages a day across the whole test page
const SESSION_MSGS = 120;   // messages from the person in one chat session (a session is about 25 to 30)

function svc() {
  const k = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return { apikey: k, Authorization: `Bearer ${k}`, "Content-Type": "application/json" };
}
function passOk(given) {
  const want = process.env.TRY_PASSCODE || "";
  if (!want || typeof given !== "string") return false;
  const h = (s) => crypto.createHash("sha256").update(s.trim().toLowerCase()).digest();
  return crypto.timingSafeEqual(h(given), h(want));
}
const str = (v, max) => (typeof v === "string" ? v : "").trim().slice(0, max);

// The hidden note and the page markers come out of what the person sees.
// A note that was cut off before its closing tag is removed to the end.
export function visible(text) {
  return String(text || "")
    .replace(/<note>[\s\S]*?<\/note>/gi, "")
    .replace(/<note>[\s\S]*$/i, "")
    .replace(/<\/?note>/gi, "")
    .replace(/<<[^>]*>>/g, "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// the main Chat's own code, run for one turn; gives back what it would have sent to the browser
async function askChat(body) {
  let status = 200, out = null;
  const res = { status(c) { status = c; return res; }, json(d) { out = d; return res; }, setHeader() { return res; }, end() { return res; } };
  await chat({ method: "POST", headers: {}, body }, res);
  return { status, data: out };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const b = req.body || {};
  if (!process.env.TRY_PASSCODE) return res.status(500).json({ error: "The test page is not set up yet." });
  if (!passOk(b.passcode)) {
    await new Promise((r) => setTimeout(r, 600));   // slows down guessing
    return res.status(401).json({ error: "That passcode is not right." });
  }

  try {
    if (b.action === "enter") return res.status(200).json({ ok: true });

    if (b.action === "chat") {
      const msgs = (Array.isArray(b.messages) ? b.messages : [])
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
        .map((m) => ({ role: m.role, content: m.content.slice(0, 6000) }));
      if (!msgs.length || msgs[msgs.length - 1].role !== "user") return res.status(400).json({ error: "Nothing to answer." });
      if (msgs.filter((m) => m.role === "user").length > PER_CHAT) return res.status(200).json({ limit: true });

      // the day's count; if it cannot be counted, nothing is answered (the cost limit comes first)
      const c = await fetch(`${SUPABASE_URL}/rest/v1/rpc/try_count`, { method: "POST", headers: svc(), body: JSON.stringify({ lim: PER_DAY }) });
      if (!c.ok) { console.error("try_count failed", c.status, await c.text()); return res.status(500).json({ error: "The test page is not set up yet." }); }
      if ((await c.json()) !== true) return res.status(200).json({ limit: true });

      // Sussuri speaks first on the page, and the model needs the person's side to come first
      if (msgs[0].role === "assistant") msgs.unshift({ role: "user", content: "(The person has opened the chat.)" });

      const r = await askChat({ system: TRY_PROMPT, messages: msgs, max_tokens: 800, name: str(b.name, 60) });
      const d = r.data || {};
      const raw = d.content && d.content[0] && typeof d.content[0].text === "string" ? d.content[0].text : "";
      if (!raw) { console.error("try chat: no reply", r.status, JSON.stringify(d).slice(0, 300)); return res.status(502).json({ error: "Sussuri could not answer just now." }); }
      const support = !!d.crisis || /<<\s*SUPPORT\s*>>/i.test(raw);
      const reply = visible(raw);
      if (!reply) return res.status(502).json({ error: "Sussuri could not answer just now." });
      // reply: what the person sees. raw: the same with its note, kept by the page only to send back next turn.
      return res.status(200).json({ reply, raw, support });
    }

    // ---- the four-stage chat session (/chat-session). The engine is api/_session.js; its wording is in api/_session/.
    //   s-start  a new session: the opening statement         s-load  come back to a saved one
    //   s-turn   one member message, or the Change button, or Carry on after a pause
    //   s-feedback  the four answers and the share tick box
    if (b.action === "s-start" || b.action === "s-load" || b.action === "s-turn" || b.action === "s-feedback") {
      const T = `${SUPABASE_URL}/rest/v1/try_sessions`;
      const put = async (id, S) => {
        const row = { id, updated_at: new Date().toISOString(), first_name: S.name, state: S, stage: view(S).stage, step: S.step, finished: S.mode === "done" };
        const w = await fetch(T, { method: "POST", headers: { ...svc(), Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(row) });
        if (!w.ok) { console.error("session save failed", w.status, await w.text()); throw new Error("save"); }
      };
      const shown = (S) => S.log.map((m) => ({ who: m.r === "s" ? "sus" : "you", text: m.t }));
      if (b.action === "s-start") {
        const id = crypto.randomUUID();
        let first;
        try { first = b.engine === 2 ? await begin2(str(b.name, 60)) : begin(str(b.name, 60)); }
        catch (e) { console.error("session start failed", String(e).slice(0, 400)); return res.status(502).json({ error: "Sussuri could not start just now." }); }
        const { S, reply } = first;
        await put(id, S);
        return res.status(200).json({ id, reply, messages: shown(S), view: view(S), words: words() });
      }
      const id = str(b.id, 40);
      if (!/^[0-9a-f-]{36}$/.test(id)) return res.status(400).json({ error: "Unknown session." });
      const g = await fetch(`${T}?id=eq.${id}&select=state`, { headers: svc() });
      if (!g.ok) { console.error("session load failed", g.status, await g.text()); return res.status(500).json({ error: "The test page is not set up yet." }); }
      const S0 = ((await g.json())[0] || {}).state;
      if (!S0 || S0.stripped) return res.status(404).json({ error: "That session was not found." });
      if (b.action === "s-feedback") {
        // The four answers. The chat stays readable by Mark only when the box was ticked; otherwise the words of the
        // chat are removed here and only the scores, the gap list and where they stopped are kept.
        const share = b.share === true;
        const answers = (Array.isArray(b.answers) ? b.answers : []).slice(0, 4).map((a) => str(a, 4000));
        const keep = share ? S0 : { v: S0.v, name: S0.name, mode: S0.mode, step: S0.step, phase: S0.phase, sort: S0.sort, scores: S0.scores,
          parked: S0.parked, gaps: S0.gaps, stopped: S0.stopped, started: S0.started, finished: S0.finished, flags: S0.flags, turns: S0.log.length, stripped: true };
        const w = await fetch(`${T}?id=eq.${id}`, { method: "PATCH", headers: { ...svc(), Prefer: "return=minimal" },
          body: JSON.stringify({ updated_at: new Date().toISOString(), shared: share, feedback: { answers, at: new Date().toISOString() }, state: keep }) });
        if (!w.ok) { console.error("session feedback save failed", w.status, await w.text()); return res.status(500).json({ error: "That did not send. Please try again." }); }
        return res.status(200).json({ ok: true });
      }
      if (b.action === "s-load") return res.status(200).json({ id, messages: shown(S0), view: view(S0), words: words() });

      const input = b.resume === true ? { resume: true } : typeof b.change === "string" ? { change: str(b.change, 4) } : { text: str(b.text, 6000) };
      if (input.text === "") return res.status(400).json({ error: "Nothing to answer." });
      if (S0.log.filter((m) => m.r === "m").length >= SESSION_MSGS) return res.status(200).json({ limit: true });
      if (input.text) {
        const c = await fetch(`${SUPABASE_URL}/rest/v1/rpc/try_count`, { method: "POST", headers: svc(), body: JSON.stringify({ lim: PER_DAY }) });
        if (!c.ok) { console.error("try_count failed", c.status, await c.text()); return res.status(500).json({ error: "The test page is not set up yet." }); }
        if ((await c.json()) !== true) return res.status(200).json({ limit: true });
      }
      let out;
      try { out = S0.v === 2 ? await turn2(S0, input) : await turn(S0, input); }
      catch (e) { console.error("session turn failed", String(e).slice(0, 400)); return res.status(502).json({ error: "Sussuri could not answer just now." }); }
      if (!out.reply) return res.status(400).json({ error: "Nothing to answer." });
      await put(id, out.S);
      return res.status(200).json({ reply: out.reply, support: !!out.support, view: view(out.S) });
    }

    if (b.action === "feedback") {
      const share = b.share === true;
      const clearer = Number.isInteger(b.clearer) && b.clearer >= 1 && b.clearer <= 5 ? b.clearer : null;
      const again = ["Yes", "Maybe", "No"].includes(b.again) ? b.again : null;
      let chatRows = null;
      if (share && Array.isArray(b.chat)) {
        chatRows = b.chat.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
          .slice(0, 2 * PER_CHAT + 2).map((m) => ({ role: m.role, content: m.content.slice(0, 6000) }));
      }
      const row = {
        first_name: str(b.name, 60), clearer, useful: str(b.useful, 4000), off_moment: str(b.off, 4000), again,
        messages: Number.isInteger(b.count) && b.count >= 0 ? Math.min(b.count, 999) : 0,
        shared: !!chatRows, chat: chatRows   // not ticked: no chat is sent by the page, and none is kept here
      };
      const w = await fetch(`${SUPABASE_URL}/rest/v1/try_feedback`, { method: "POST", headers: { ...svc(), Prefer: "return=minimal" }, body: JSON.stringify(row) });
      if (!w.ok) { console.error("try feedback save failed", w.status, await w.text()); return res.status(500).json({ error: "That did not send. Please try again." }); }
      return res.status(200).json({ ok: true });
    }

    if (b.action === "list") {
      const g = await fetch(`${SUPABASE_URL}/rest/v1/try_feedback?select=*&order=created_at.desc&limit=300`, { headers: svc() });
      if (!g.ok) { console.error("try list failed", g.status, await g.text()); return res.status(500).json({ error: "The feedback could not be read just now." }); }
      return res.status(200).json({ rows: await g.json() });
    }

    return res.status(400).json({ error: "Unknown request." });
  } catch (e) {
    console.error("try failed", e);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
}
