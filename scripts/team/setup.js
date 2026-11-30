#!/usr/bin/env node
/* One-time setup of Green Vision team sync on one teammate's computer.

     node scripts/team/setup.js --name Rishabh --key <team key>
     node scripts/team/setup.js --off          (remove the hooks again)

   Writes only files git ignores, because .claude/ is in .gitignore and the
   repo is public - the team key must never be committed:
     .claude/team.json            your name, the team key, the feed URL
     .claude/settings.local.json  the four hooks (merged into what is there)
     .claude/commands/sync.md     /sync     push your work and pull everyone's now
     .claude/commands/team.md     /team     show what everyone is doing

   Then puts this folder on the shared branch (team-live): switches to it if
   it exists on GitHub, or creates and pushes it from the current commit if
   this is the first teammate. Uncommitted work comes along unchanged. */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const CL = path.join(ROOT, ".claude");
const args = process.argv.slice(2);
const opt = n => { const i = args.indexOf("--" + n); return i >= 0 ? (args[i + 1] || "") : ""; };
const has = n => args.includes("--" + n);
const git = a => execFileSync("git", a, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = a => { try { return { ok: true, out: git(a) }; } catch (e) { return { ok: false, out: String(e.stderr || e.message).trim() }; } };
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };

fs.mkdirSync(path.join(CL, "commands"), { recursive: true });
const settingsFile = path.join(CL, "settings.local.json");
const settings = readJSON(settingsFile, {});
settings.hooks = settings.hooks || {};
const MARK = "scripts/team/gv-team.js";
for (const ev of Object.keys(settings.hooks))   // drop any earlier copy of our hooks
  settings.hooks[ev] = (settings.hooks[ev] || []).filter(g => !(g.hooks || []).some(h => String(h.command || "").includes(MARK)));

if (has("off")) {
  for (const ev of Object.keys(settings.hooks)) if (!settings.hooks[ev].length) delete settings.hooks[ev];
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  console.log("Team sync hooks removed. (.claude/team.json kept; delete it to forget the key.)");
  process.exit(0);
}

const name = opt("name").trim(), key = opt("key").trim();
const branch = opt("branch").trim() || "team-live";
if (!name || !key) {
  console.log('Usage: node scripts/team/setup.js --name <your first name> --key <team key> [--branch team-live]');
  process.exit(1);
}

// Sanity: we must be inside the green-vision git repo, and .claude/ must be ignored.
if (!tryGit(["rev-parse", "--is-inside-work-tree"]).ok) { console.log("Run this inside the green-vision folder (a git repo)."); process.exit(1); }
if (!tryGit(["check-ignore", "-q", ".claude/team.json"]).ok) {
  console.log("Refusing to continue: .claude/ is not ignored by git here, so the team key could be committed. Add `.claude/` to .gitignore first.");
  process.exit(1);
}

const prev = readJSON(path.join(CL, "team.json"), {});
const extra = opt("url") ? { url: opt("url").replace(/\/+$/, "") } : {};
fs.writeFileSync(path.join(CL, "team.json"), JSON.stringify(Object.assign(prev, { name, key, branch, autosync: !has("no-autosync") }, extra), null, 2));

const script = path.join(ROOT, "scripts", "team", "gv-team.js").split(path.sep).join("/");
const cmd = sub => `node "${script}" ${sub}`;
const add = (ev, sub, matcher, timeout) => {
  const g = { hooks: [{ type: "command", command: cmd(sub), timeout }] };
  if (matcher) g.matcher = matcher;
  (settings.hooks[ev] = settings.hooks[ev] || []).push(g);
};
add("SessionStart", "session-start", null, 60);
add("UserPromptSubmit", "prompt", null, 60);
add("PostToolUse", "post-tool", "Edit|Write|MultiEdit|NotebookEdit", 20);
add("Stop", "stop", null, 120);
fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

fs.writeFileSync(path.join(CL, "commands", "sync.md"),
`---
description: Push my work to the team now and pull everyone else's
---
Run \`node "${script}" sync\` with the Bash tool and tell me, in two or three plain sentences, what was pushed, what came in from teammates, and anything that needs my attention (for example a conflict).
`);
fs.writeFileSync(path.join(CL, "commands", "team.md"),
`---
description: Show what everyone on the team is doing right now
---
Run \`node "${script}" feed 30\` with the Bash tool. Summarise it for me grouped by person: what each teammate is working on now, what they finished recently, and any files two people are both changing.
`);

// Put this folder on the shared branch.
let note = "";
const cur = tryGit(["rev-parse", "--abbrev-ref", "HEAD"]).out;
if (cur === branch) note = `Already on ${branch}.`;
else {
  tryGit(["fetch", "-q", "origin", branch]);
  const remote = tryGit(["rev-parse", "--verify", "-q", `origin/${branch}`]).ok;
  const local = tryGit(["rev-parse", "--verify", "-q", branch]).ok;
  let r;
  if (local) r = tryGit(["switch", branch]);
  else if (remote) r = tryGit(["switch", "-c", branch, "--track", `origin/${branch}`]);
  else {
    r = tryGit(["switch", "-c", branch]);
    if (r.ok) { const p = tryGit(["push", "-u", "origin", branch]); note = p.ok ? `Created ${branch} on GitHub from your current commit.` : `Created ${branch} locally; pushing it failed: ${p.out}`; }
  }
  if (!r.ok) note = `Could not switch to ${branch} (${r.out.split("\n")[0]}). Commit or stash your work, then run: git switch ${branch}`;
  else if (!note) note = `Switched this folder from ${cur} to ${branch}. Your uncommitted work came along.`;
}

console.log(`Team sync is set up for "${name}".
  ${note}
  Restart Claude Code in this folder. From then on:
    - your Claude sees teammates' activity before every message and after every edit
    - files your Claude edits are committed and pushed to ${branch} at the end of each turn
    - /sync pushes and pulls right now; /team shows what everyone is doing
  Live page for anyone: ${(extra.url || prev.url || "https://green-vision-api.greenvision-rk.workers.dev")}/team/live
  Turn it off any time: node scripts/team/setup.js --off`);
