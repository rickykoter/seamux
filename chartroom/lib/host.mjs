// Which host Claude is running in, so chartroom knows where its studio can go.
//
// A copy of lookout/lib/host.mjs's detectHost, sessionIds and hostLine (ADR
// 0004 keeps plugins from importing each other); chartroom's probe checks the
// two agree on every signal. Change both together. chartroom needs none of
// seamux to run: with no SEAMUX_* signal the host is terminal or
// desktop, and the studio is a URL.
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
