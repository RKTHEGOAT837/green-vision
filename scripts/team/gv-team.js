#!/usr/bin/env node
/* Green Vision team sync: live shared context between teammates' Claude Code sessions.

   Each teammate uses Claude Code on their OWN account. This script is wired
   into their Claude Code hooks by setup.js and does three things:

     1. Context, live.  Every time Claude edits a file or finishes a task, a
        one-line event goes to the team feed (the Worker's /team/events).
        Before every prompt, and after every edit, the events other
        teammates posted since we last looked are handed to this Claude as
        context - so it knows what the others are doing within seconds.

     2. Code, continuous.  Everyone works on one shared branch (team-live by
        default). At the end of every Claude turn the files THIS session
        edited - and only those, never unrelated local changes - are
        committed and pushed. Before every prompt the branch is pulled.
        main is never touched: it feeds the public web build and releases,
        so merging team work into main stays a deliberate step.

     3. Collision warnings.  When Claude edits a file a teammate touched in
        the last 15 minutes, Claude is told who and when, before it goes on.

   Every network and git step is bounded and fails quietly: a dead feed or
   an offline laptop must never block anyone's Claude session.

   Usage (hooks call these; people use the last three):
     node gv-team.js session-start | prompt | post-tool | stop
     node gv-team.js sync            commit + push this session's edits now, then pull
     node gv-team.js note "text"     post a message to the team
     node gv-team.js feed [n]        print the latest n events */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

/* Canonical paths. On Windows the same folder can arrive as C:\Users\RISHAB~1\...
   (8.3 short name), C:/Users/Rishabh Khara/... or with different letter
   case, and path.relative() between two spellings of one folder gives
   "..\..\..": the edit would silently go unrecorded and never be pushed. */
const canon = p => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const ROOT = canon(process.env.CLAUDE_PROJECT_DIR || path.resolve(__dirname, "..", ".."));
const CFG_FILE = path.join(ROOT, ".claude", "team.json");
const STATE_FILE = path.join(ROOT, ".claude", "team-state.json");
const DEFAULT_URL = "https://green-vision-api.greenvision-rk.workers.dev";

const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const cfg = Object.assign({ url: DEFAULT_URL, branch: "team-live", autosync: true }, readJSON(CFG_FILE, {}));
const state = Object.assign({ lastSeen: 0, lastPull: 0, edits: {}, posted: {} }, readJSON(STATE_FILE, {}));
const saveState = () => { try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch {} };

function readStdin() {
  try { const s = fs.readFileSync(0, "utf8"); return s ? JSON.parse(s) : {}; } catch { return {}; }
}
function out(event, text) {
  if (!text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
}
function git(args, timeout = 20000) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function tryGit(args, timeout) { try { return { ok: true, out: git(args, timeout) }; } catch (e) { return { ok: false, out: String((e.stderr || e.message || "")).trim() }; } }

async function api(method, query, body) {
  if (!cfg.key || !cfg.name) return null;
  try {
    const r = await fetch(cfg.url + "/team/events" + (query || ""), {
      method, signal: AbortSignal.timeout(3500),
      headers: { "content-type": "application/json", "x-team-key": cfg.key },
      body: body ? JSON.stringify(body) : undefined
    });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
const post = (kind, text, files) => api("POST", "", { who: cfg.name, kind, text, files: files || [] });

const ago = ts => { const m = Math.round((Date.now() - ts) / 60000); return m < 1 ? "just now" : m < 60 ? m + " min ago" : Math.round(m / 60) + " h ago"; };
const fmt = e => `- ${e.who} (${ago(e.ts)}, ${e.kind}): ${e.text}${e.files && e.files.length ? "  [" + e.files.join(", ") + "]" : ""}`;

/* Events from OTHER people since we last looked. */
async function fresh() {
  const j = await api("GET", "?since=" + (state.lastSeen || 0) + "&limit=100");
  if (!j) return [];
  const ev = j.events || [];
  if (!state.lastSeen && ev.length) ev.splice(0, Math.max(0, ev.length - 15));   // first contact: recent only
  for (const e of ev) state.lastSeen = Math.max(state.lastSeen, e.id);
  return ev.filter(e => e.who !== cfg.name);
}

function onTeamBranch() {
  const b = tryGit(["rev-parse", "--abbrev-ref", "HEAD"], 5000);
  return b.ok && b.out === cfg.branch;
}

/* Merge origin/<branch> into HEAD, all or nothing.

   MERGE, NOT `pull --rebase --autostash`. That was the first version and it
   was wrong in the worst way: when the stashed local edit and the incoming
   commit touched the same file, git popped the stash WITH conflict markers
   into the working file and still exited 0 - "<<<<<<< Updated upstream"
   landed inside the teammate's file and the hook reported success.

   A plain merge never stashes. It refuses outright to touch a file the user
   has uncommitted changes in ("would be overwritten") and leaves everything
   as it was; and if two COMMITTED changes conflict, `merge --abort` restores
   the pre-merge state exactly. Either way nothing is left half-done. */
function mergeIn() {
  const r = tryGit(["merge", "-q", "--no-edit", `origin/${cfg.branch}`], 60000);
  if (r.ok) return { ok: true };
  if (tryGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], 5000).ok) tryGit(["merge", "--abort"], 15000);
  return { ok: false, why: r.out };
}

/* Bring teammates' pushed commits in. Rate-limited to one fetch per 5 s. */
function pull(force) {
  if (!cfg.autosync || !onTeamBranch()) return "";
  if (!force && Date.now() - (state.lastPull || 0) < 5000) return "";
  state.lastPull = Date.now();
  if (!tryGit(["fetch", "-q", "origin", cfg.branch], 15000).ok) return "";
  const n = tryGit(["rev-list", "--count", `HEAD..origin/${cfg.branch}`], 5000);
  if (!n.ok || n.out === "0") return "";
  const log = tryGit(["log", "--format=%an: %s", `HEAD..origin/${cfg.branch}`], 5000).out;
  const files = tryGit(["diff", "--name-only", `HEAD...origin/${cfg.branch}`], 5000).out.split("\n").filter(Boolean);
  const m = mergeIn();
  if (!m.ok) {
    const dirty = /overwritten|uncommitted/i.test(m.why);
    return `TEAM CODE NOT PULLED: teammates pushed ${n.out} commit(s) to ${cfg.branch} (${files.slice(0, 10).join(", ")}) ` +
      (dirty ? "that touch files with uncommitted changes here. They will merge automatically once this turn's edits are committed (end of turn, or /sync)."
             : "that conflict with commits here. Nothing was changed. Tell the user; it needs resolving by hand (git merge origin/" + cfg.branch + ").");
  }
  return `Teammates' code was just pulled into this folder (${n.out} commit(s) on ${cfg.branch}):\n${log}\nFiles changed: ${files.slice(0, 25).join(", ")}\nRe-read any of these files before editing them.`;
}

/* Commit and push only the files this session edited. */
function push(sessionId, summary) {
  if (!cfg.autosync) return "autosync is off";
  if (!onTeamBranch()) return `not on ${cfg.branch}; nothing pushed`;
  const files = Object.keys(state.edits[sessionId] || {}).filter(f => fs.existsSync(path.join(ROOT, f)) || tryGit(["ls-files", "--error-unmatch", f], 5000).ok);
  if (!files.length) return "";
  const changed = tryGit(["status", "--porcelain", "--", ...files], 10000).out;
  if (!changed) { state.edits[sessionId] = {}; return ""; }
  tryGit(["add", "--", ...files], 15000);
  const msg = `team-live (${cfg.name}): ${String(summary || "work in progress").replace(/\s+/g, " ").slice(0, 72)}`;
  const c = tryGit(["commit", "-q", "-m", msg, "--", ...files], 20000);
  if (!c.ok) return "commit failed: " + c.out.slice(0, 200);
  state.edits[sessionId] = {};
  tryGit(["fetch", "-q", "origin", cfg.branch], 15000);
  const m = mergeIn();
  if (!m.ok) return /overwritten|uncommitted/i.test(m.why)
    ? "committed locally; not pushed yet because a teammate's change touches a file with other uncommitted edits here. Run /sync once those are saved"
    : "committed locally, but it conflicts with a teammate's change. Nothing was pushed; resolve with git merge origin/" + cfg.branch + ", then /sync";
  const p2 = tryGit(["push", "-q", "origin", "HEAD:" + cfg.branch], 60000);
  return p2.ok ? `pushed ${files.length} file(s) to ${cfg.branch}` : "committed locally; push failed: " + p2.out.slice(0, 200);
}

/* The last thing Claude said this turn, as the one-line summary of the task. */
function lastAssistantText(transcriptPath) {
  try {
    const lines = fs.readFileSync(transcriptPath, "utf8").trim().split("\n").reverse();
    for (const l of lines) {
      const j = JSON.parse(l);
      const c = j.message && j.message.role === "assistant" && j.message.content;
      const t = Array.isArray(c) ? c.filter(x => x.type === "text").map(x => x.text).join(" ") : (typeof c === "string" ? c : "");
      if (t && t.trim()) return t.replace(/[#*`>|]/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
    }
  } catch {}
  return "";
}

const rel = f => {
  if (!f) return null;
  const abs = canon(path.resolve(ROOT, f));
  let r = path.relative(ROOT, abs);
  if ((r.startsWith("..") || path.isAbsolute(r)) && process.platform === "win32") {
    const lo = path.relative(ROOT.toLowerCase(), abs.toLowerCase());
    if (!lo.startsWith("..") && !path.isAbsolute(lo)) r = abs.slice(abs.length - lo.length);
  }
  r = r.split(path.sep).join("/");
  return !r || r.startsWith("..") || path.isAbsolute(r) || r.startsWith(".claude/") ? null : r;
};

async function main() {
  const cmd = process.argv[2];
  if (!cfg.key || !cfg.name) {
    if (["sync", "note", "feed"].includes(cmd)) console.log("Team sync is not set up here. Run: node scripts/team/setup.js --name <you> --key <team key>");
    return;
  }

  if (cmd === "session-start") {
    readStdin();
    const code = pull(true);
    const j = await api("GET", "?since=0&limit=25");
    const ev = (j && j.events) || [];
    for (const e of ev) state.lastSeen = Math.max(state.lastSeen, e.id);
    saveState();
    const lines = ev.filter(e => e.who !== cfg.name).slice(-15).map(fmt);
    out("SessionStart",
      `GREEN VISION TEAM SYNC is on. You are working as "${cfg.name}" on branch ${cfg.branch}. ` +
      `Teammates work in parallel in their own Claude sessions; their activity arrives as context before each prompt.` +
      (lines.length ? `\nRecent team activity:\n${lines.join("\n")}` : "\nNo recent team activity.") +
      (code ? "\n" + code : "") +
      `\nBefore editing a file a teammate recently touched, re-read it. Never revert a teammate's change unless the user asks.`);
    return;
  }

  if (cmd === "prompt") {
    readStdin();
    const code = pull(false);
    const ev = await fresh();
    saveState();
    const parts = [];
    if (ev.length) parts.push("Live team updates since your last message:\n" + ev.map(fmt).join("\n"));
    if (code) parts.push(code);
    out("UserPromptSubmit", parts.join("\n\n"));
    return;
  }

  if (cmd === "post-tool") {
    const inp = readStdin();
    const ti = inp.tool_input || {};
    const f = rel(ti.file_path || ti.notebook_path || "");
    if (!f) return;
    const sid = inp.session_id || "default";
    (state.edits[sid] = state.edits[sid] || {})[f] = Date.now();
    // One "editing" event per file per 2 minutes, so the feed stays readable.
    const k = cfg.name + "|" + f;
    if (Date.now() - (state.posted[k] || 0) > 120000) {
      state.posted[k] = Date.now();
      await post("edit", `editing ${f}`, [f]);
    }
    const ev = await fresh();
    saveState();
    const recent = await api("GET", "?since=0&limit=100");
    const clash = ((recent && recent.events) || []).filter(e => e.who !== cfg.name && Date.now() - e.ts < 15 * 60000 && (e.files || []).includes(f));
    const parts = [];
    if (clash.length) {
      const last = {};
      for (const e of clash) last[e.who] = Math.max(last[e.who] || 0, e.ts);
      parts.push(`HEADS-UP: ${Object.entries(last).map(([w, t]) => w + " (" + ago(t) + ")").join(", ")} also changed ${f} in the last 15 minutes. Their version may not be pulled yet. Avoid overwriting their work; mention this to the user if your edits overlap.`);
    }
    if (ev.length) parts.push("Live team updates:\n" + ev.map(fmt).join("\n"));
    out("PostToolUse", parts.join("\n\n"));
    return;
  }

  if (cmd === "stop") {
    const inp = readStdin();
    if (inp.stop_hook_active) return;
    const sid = inp.session_id || "default";
    const files = Object.keys(state.edits[sid] || {});
    if (!files.length) { saveState(); return; }
    const summary = lastAssistantText(inp.transcript_path || "");
    const res = push(sid, summary);
    await post("done", (summary || "Finished a task") + (res ? `  (${res})` : ""), files);
    saveState();
    return;
  }

  if (cmd === "sync") {
    const sids = Object.keys(state.edits);
    const results = sids.map(s => push(s, "sync")).filter(Boolean);
    const code = pull(true);
    const ev = await fresh();
    saveState();
    console.log(results.join("\n") || "Nothing of yours to push.");
    console.log(code || "Already up to date with teammates' code.");
    console.log(ev.length ? "New team activity:\n" + ev.map(fmt).join("\n") : "No new team activity.");
    return;
  }

  if (cmd === "note") {
    const text = process.argv.slice(3).join(" ").trim();
    if (!text) { console.log('Usage: node scripts/team/gv-team.js note "message"'); return; }
    console.log((await post("note", text)) ? "Posted to the team feed." : "Could not reach the team feed.");
    return;
  }

  if (cmd === "feed") {
    const n = Math.min(100, parseInt(process.argv[3] || "20", 10) || 20);
    const j = await api("GET", "?since=0&limit=" + n);
    if (!j) { console.log("Could not reach the team feed."); return; }
    console.log(j.events.length ? j.events.map(fmt).join("\n") : "The feed is empty.");
    return;
  }

  console.log("Commands: session-start | prompt | post-tool | stop | sync | note \"text\" | feed [n]");
}

/* No process.exit(): on Windows, exiting while fetch's sockets are still
   closing aborts Node with "Assertion failed: !(handle->flags &
   UV_HANDLE_CLOSING)". Letting the event loop drain ends it cleanly; the
   timer is a backstop in case a socket lingers, and is unref'd so it never
   delays a normal exit. */
main().catch(() => {}).finally(() => { process.exitCode = 0; setTimeout(() => process.exit(0), 4000).unref(); });
