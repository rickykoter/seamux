// Text bound for a PR, cleaned (plan pr-proof-detail): the home folder as ~,
// the user and host names as placeholders, and secrets as [redacted]. With a
// repo's proof.attach at on-pr no person reads the proof before it uploads,
// so every string proof.md carries, and every log it attaches, passes here
// first. It knows secret shapes and this machine's names; a repo's own
// internal names (tools/scrub_check.py's list) are not its to know.
import os from "node:os";
import fs from "node:fs";

export const REDACTED = "[redacted]";
// A variable whose name says it holds a secret.
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH)/i;
// Token shapes, each specific enough to leave ordinary words alone.
const TOKENS = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,             // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,           // GitHub fine-grained tokens
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,                // Anthropic keys
  /\bsk-[A-Za-z0-9_-]{20,}/g,                    // OpenAI-style keys
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,              // AWS access key ids
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,            // Slack tokens
  /\bAIza[0-9A-Za-z_-]{35}\b/g,                  // Google API keys
  /\bnpm_[A-Za-z0-9]{36}\b/g,                    // npm tokens
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g,    // JWTs
];
const KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
// "Authorization: Bearer x", a URL's user:password@, and name=value or
// "name": "value" where the name says secret.
// Every run is bounded, so a megabyte of one word costs a pass, not hours
// of backtracking. A bearer value needs a digit: "Basic configuration" stays.
const BEARER = /\b(Bearer|Basic|token)\s+(?=[A-Za-z0-9._~+/-]{0,500}\d)[A-Za-z0-9._~+/-]{12,500}=*/g;
const URL_CREDS = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/:@]{1,200}:[^\s/@]{1,200}@/gi;
const ASSIGN = /(\b[A-Za-z0-9_-]{0,40}?(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_-]{0,40}["']?\s{0,5}[:=]\s{0,5}["']?)([^\s"',;}]{6,})/gi;
// The same name with a quoted value: the whole quote goes, spaces and all.
const ASSIGN_QUOTED = /(\b[A-Za-z0-9_-]{0,40}?(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_-]{0,40}["']?\s{0,5}[:=]\s{0,5})(?:"([^"\n]{1,500})"|'([^'\n]{1,500})')/gi;
// A home path where a path starts: not the tail of a URL or of src/home/x.
const HOME_PATH = /(^|[\s"'`=:(\[,<>])\/(?:Users|home)\/[^/\s"'`]+/gm;

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// What this machine calls itself, read once per call so a probe can pass its own.
export function machine({ home = os.homedir(), user, host, env = process.env } = {}) {
  let u = user;
  if (u === undefined) { try { u = os.userInfo().username; } catch { u = env.USER || ""; } }
  const h = host === undefined ? os.hostname() : host;
  let real = home;
  try { real = fs.realpathSync(home); } catch { /* the home as given */ }
  return { homes: [...new Set([home, real].filter(Boolean))], user: u || "", host: h || "", env };
}

export function scrub(text, m = machine()) {
  let s = String(text ?? "");
  // A key block whose start was cut off (a log's end kept): the key-like
  // lines just before its end line go with it.
  const end = s.search(/-----END [A-Z ]*PRIVATE KEY-----/), begin = s.search(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
  if (end >= 0 && (begin < 0 || begin > end)) {
    const before = s.slice(0, end).split("\n");
    before.pop(); // the end line's own start
    while (before.length && /^[A-Za-z0-9+/=]+$/.test(before[before.length - 1].trim())) before.pop();
    s = (before.length ? before.join("\n") + "\n" : "") + "[redacted private key]" + s.slice(end).replace(/^-----END [A-Z ]*PRIVATE KEY-----/, "");
  }
  s = s.replace(KEY_BLOCK, "[redacted private key]");
  // A secret variable's value, wherever it shows, longest first so one value
  // inside another goes whole.
  const vals = Object.entries(m.env || {}).filter(([k, v]) => SECRET_NAME.test(k) && typeof v === "string" && v.length >= 8)
    .map(([, v]) => v).sort((a, b) => b.length - a.length);
  for (const v of vals) s = s.split(v).join(REDACTED);
  for (const re of TOKENS) s = s.replace(re, REDACTED);
  s = s.replace(BEARER, (all, kind) => `${kind} ${REDACTED}`);
  s = s.replace(URL_CREDS, `$1${REDACTED}@`);
  // Each quote runs to its own kind, so the other kind inside (don't) stays in.
  s = s.replace(ASSIGN_QUOTED, (all, name, dq, sq) => {
    const q = dq !== undefined ? '"' : "'", val = dq !== undefined ? dq : sq;
    return /^\[redacted/.test(val) ? all : `${name}${q}${REDACTED}${q}`;
  });
  s = s.replace(ASSIGN, (all, name, val) => val === REDACTED || /^\[redacted/.test(val) ? all : name + REDACTED);
  // This machine's names: its home folders first, then any other home path,
  // then the user and host names as whole words.
  for (const h of m.homes.sort((a, b) => b.length - a.length)) if (h && h !== "/") s = s.split(h).join("~");
  s = s.replace(HOME_PATH, "$1~");
  if (m.user && m.user.length >= 3) s = s.replace(new RegExp(`\\b${esc(m.user)}\\b`, "g"), "<user>");
  for (const h of [m.host, String(m.host).replace(/\.local$/, "")])
    if (h && h.length >= 3) s = s.replace(new RegExp(`\\b${esc(h)}\\b`, "g"), "<host>");
  return s;
}

// The lines of a log worth reading first: those that name an error, a
// failure, an assertion, an exception or a pass mark, then the last few,
// at most `max`, each cut at `width`, in log order. By rule, not by a
// model, so it cannot be talked into echoing more of the log. Scrub first:
// a cut must never split a secret out of the shape that finds it.
// A word's start only, so AssertionError and FAILED count.
const KEY_RE = /\b(error|fail|assert|exception|panic|traceback|timed out|timeout|passed)|[✓✗✔✘]/i;
export const KEY_MAX = 12, KEY_TAIL = 5, KEY_WIDTH = 200;
export function keyLines(text, { max = KEY_MAX, tail = KEY_TAIL, width = KEY_WIDTH } = {}) {
  const lines = String(text ?? "").split(/\r?\n/).map((l, i) => [i, l]).filter(([, l]) => l.trim());
  const last = new Set(lines.slice(-tail).map(([i]) => i));
  const marked = lines.filter(([i, l]) => KEY_RE.test(l) && !last.has(i)).slice(0, Math.max(0, max - last.size));
  const pick = new Set([...marked.map(([i]) => i), ...last]);
  return lines.filter(([i]) => pick.has(i)).map(([, l]) => l.length > width ? l.slice(0, width - 1) + "…" : l);
}
