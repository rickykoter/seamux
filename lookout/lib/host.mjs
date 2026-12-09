// Which host Claude is running in, so a verb knows where a page can go.
//
// The same rule lives in deep-plan/lib/host.mjs: ADR 0004 keeps the plugins from
// importing each other, so each carries a copy, and both probes check that
// the two copies agree. Change both together.
//
//   SEAMUX_HOST=seamux|orca|desktop|terminal|remote  beats every signal below
//   SEAMUX_PANE_ID set                                seamux (the app's own tmux)
//   CLAUDE_CODE_REMOTE=true                           remote (documented)
//   ORCA_WORKTREE_ID set                              orca (a terminal Orca manages)
//   ORCA_AGENT_SESSION_ID set                         orca (an Orca agent pane, ADR 0139)
//   CLAUDE_CODE_ENTRYPOINT desktop values             desktop (undocumented; may move)
//   anything else                                     terminal
//
// cmux was retired as a host: SEAMUX_HOST=cmux is reported and ignored like
// any unknown value, and cmux's own variables are not read.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const HOSTS = ["seamux", "orca", "desktop", "terminal", "remote"];
export const DESKTOP_ENTRYPOINTS = ["claude-desktop", "claude-desktop-3p", "local-agent"];

// Returns { host, why }. An unknown SEAMUX_HOST is reported and ignored, so a
// typo never sends pages nowhere; cmux, a host no longer, says so.
export function detectHost(env = process.env) {
  const o = (env.SEAMUX_HOST || "").trim().toLowerCase();
  const note = !o || HOSTS.includes(o) ? ""
    : o === "cmux" ? ` (SEAMUX_HOST=${env.SEAMUX_HOST} ignored: cmux was retired as a host; use one of ${HOSTS.join(", ")})`
    : ` (SEAMUX_HOST=${env.SEAMUX_HOST} ignored: not one of ${HOSTS.join(", ")})`;
  if (HOSTS.includes(o)) return { host: o, why: "SEAMUX_HOST=" + o };
  if (env.SEAMUX_PANE_ID) return { host: "seamux", why: "SEAMUX_PANE_ID is set" + note };
  if (env.CLAUDE_CODE_REMOTE === "true") return { host: "remote", why: "CLAUDE_CODE_REMOTE=true" + note };
  // Orca sets ORCA_WORKTREE_ID only in a terminal it manages (ADR 0138).
  if (env.ORCA_WORKTREE_ID) return { host: "orca", why: "ORCA_WORKTREE_ID is set" + note };
  // Orca's agent panes set ORCA_AGENT_SESSION_ID but not ORCA_WORKTREE_ID (ADR 0139).
  if (env.ORCA_AGENT_SESSION_ID) return { host: "orca", why: "ORCA_AGENT_SESSION_ID is set" + note };
  const ep = env.CLAUDE_CODE_ENTRYPOINT || "";
  if (DESKTOP_ENTRYPOINTS.includes(ep)) return { host: "desktop", why: "CLAUDE_CODE_ENTRYPOINT=" + ep + note };
  return { host: "terminal", why: "no seamux, remote, orca or desktop signal" + note };
}

// The workspace and pane this session runs in, as the seamux app's tmux sets
// them. "" for none.
export function sessionIds(env = process.env) {
  return {
    workspace: env.SEAMUX_WORKSPACE_ID || "",
    pane: env.SEAMUX_PANE_ID || "",
  };
}

// One line for doctor-style output.
export function hostLine(env = process.env) {
  const h = detectHost(env);
  return `host: ${h.host} (${h.why})`;
}

// Where state lives on the remote host: <git root>/.seamux/state, so it
// survives in the repo when the sandbox's home does not. "" on any other
// host, or outside a git repo. The repo is CLAUDE_PROJECT_DIR's when set,
// else the cwd's, and the folder hangs off its main checkout (the parent of
// the shared .git), so every worktree and subfolder of one repo finds the
// same state. It is kept out of git through .git/info/exclude (never
// .gitignore, which would be a change to the repo itself).
export function remoteStateDir(env = process.env, cwd = process.cwd()) {
  if (detectHost(env).host !== "remote") return "";
  const from = env.CLAUDE_PROJECT_DIR || cwd;
  const git = a => spawnSync("git", ["-C", from, ...a], { encoding: "utf8", timeout: 5000 });
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const dotgit = common.status === 0 ? common.stdout.trim() : "";
  // A git dir not named .git (a submodule, a separate git dir): the
  // checkout's own top, as the hooks' bash rule takes it.
  const main = dotgit && path.basename(dotgit) === ".git";
  const root = main ? path.dirname(dotgit) : (git(["rev-parse", "--show-toplevel"]).stdout || "").trim();
  if (!root) return "";
  if (dotgit) {
    const ex = path.join(dotgit, "info", "exclude");
    try {
      const cur = fs.existsSync(ex) ? fs.readFileSync(ex, "utf8") : "";
      if (!cur.split("\n").includes("/.seamux/state/")) {
        fs.mkdirSync(path.dirname(ex), { recursive: true });
        fs.appendFileSync(ex, (cur && !cur.endsWith("\n") ? "\n" : "") + "/.seamux/state/\n");
      }
    } catch { /* a read-only .git: the folder shows as untracked, nothing worse */ }
  }
  return path.join(root, ".seamux", "state");
}

// ------------------------------------------------- .seamux file resolution
// Where a .seamux file is read from (ADR 0068). A file git tracks in this
// worktree is the branch's own, read where it is. Any other path maps to the
// same place under the main checkout (the parent of the shared .git), so
// ignored .seamux folders in many worktrees read one copy. A nested project
// folder (ops/.seamux/...) maps to the same relative path. Outside git, in
// the main checkout, or with a git dir not named .git, the path is used as
// given. Returns { path, from: "checkout" | "branch" | "main", warning }; the
// warning names an untracked worktree copy that differs from main's, and is
// printed to stderr once per file unless { warn: false }.
//
// The same function is copied into deep-plan/lib/host.mjs,
// lookout/lib/host.mjs and restack/lib/config.mjs (ADR 0004); the probes
// check the copies agree. Change all three together.
const seamuxGit = new Map(), seamuxSeen = new Map(), seamuxWarned = new Set();
export function resolveSeamux(root, rel, { warn = true } = {}) {
  // The path as given is what callers print and compare; the real path is
  // only for placing it against git's (resolved) top level.
  const given = path.resolve(root || "."), abs = path.join(given, rel);
  if (seamuxSeen.has(abs)) return seamuxSeen.get(abs);
  let base = given;
  try { base = fs.realpathSync(given); } catch { /* a folder not made yet: as given */ }
  const plain = { path: abs, from: "checkout", warning: "" };
  // git's answer depends only on the repository a folder is in, so it is kept
  // per repository: the nearest folder at or above with a .git entry (a repo,
  // a worktree or a submodule), else per folder. A plan's files in twenty
  // folders cost one git call, not twenty. git runs in that folder, which
  // exists, so a folder not made yet cannot cache a failure for its repo.
  let key = base;
  for (let d = base; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) { key = d; break; }
    if (path.dirname(d) === d) break;
  }
  if (!seamuxGit.has(key)) {
    const r = spawnSync("git", ["-C", key, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
      { encoding: "utf8", timeout: 5000 });
    const [top, common] = r.status === 0 ? r.stdout.trim().split("\n") : [];
    seamuxGit.set(key, top && common ? { top, main: path.basename(common) === ".git" ? path.dirname(common) : "" } : null);
  }
  const g = seamuxGit.get(key);
  const inTop = g && path.relative(g.top, path.join(base, rel));
  let out = plain;
  if (g && g.main && g.main !== g.top && inTop && !inTop.startsWith("..") && !path.isAbsolute(inTop)) {
    const tracked = spawnSync("git", ["-C", g.top, "ls-files", "--error-unmatch", "--", inTop],
      { encoding: "utf8", timeout: 5000 }).status === 0;
    if (tracked) out = { path: abs, from: "branch", warning: "" };
    else {
      const mp = path.join(g.main, inTop);
      const read = p => { try { return fs.readFileSync(p); } catch { return null; } };
      const mine = read(abs), theirs = mine === null ? null : read(mp);
      const warning = mine !== null && (theirs === null || !mine.equals(theirs))
        ? `seamux: ${abs} is not tracked and differs from the main checkout's copy; reading ${mp}` : "";
      out = { path: mp, from: "main", warning };
    }
  }
  seamuxSeen.set(abs, out);
  if (warn && out.warning && !seamuxWarned.has(abs)) { seamuxWarned.add(abs); console.error(out.warning); }
  return out;
}
