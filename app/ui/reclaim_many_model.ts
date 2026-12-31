// What the window for many worktrees (reclaim_many.ts) works out: whether a
// worktree is ready, why not, what forcing it keeps, and the sums. No page.
import type { Report, Step } from "./reclaim";

/** One worktree on the merged list (settle.rs landed()). */
export type Row = { path: string; branch: string; pr: number; repo: string; ws: string | null; name: string | null };

export type Verdict = {
  ready: boolean;
  /** Why it is not, a line each. */
  why: string[];
  /** The guards --force would name; null when one of them cannot be forced. */
  force: string[] | null;
  /** What forcing it does with what each guard held, a line each. */
  keeps: string[];
  bytes: number;
};

const count = (text: string): number => Number(/^(\d+)/.exec(text)?.[1] ?? 1);
const many = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;

/** What happens to what guard `name` held, once the person forces it. */
function kept(name: string, text: string, branch: string): string {
  const n = count(text);
  if (name === "dirty") return `${many(n, "uncommitted change")} ${n === 1 ? "goes" : "go"} into a git stash`;
  if (name === "ignored") return `${many(n, "ignored file")} ${n === 1 ? "moves" : "move"} to ~/.claude/crew/reclaimed`;
  if (name === "merged") return `the branch ${branch} is kept, with ${many(n, "commit")} not on the base`;
  return `overrides a plan that is not done: ${text}`;
}

/** `branch`: the one it was listed on. A worktree switched since is not the
 *  one that landed, however clean it is. */
export function judge(r: Report, branch: string): Verdict {
  if (r.branch !== branch) {
    return { ready: false, why: [r.branch ? `It is on ${r.branch} now, not the branch that merged` : "It is on no branch now"], force: null, keeps: [], bytes: bytes(r.size) };
  }
  const fails = r.checks.filter((c) => c.kind === "fail");
  const names = fails.map((c) => c.forceable ?? "");
  const can = fails.length > 0 && names.every(Boolean);
  return {
    // The count is crew-reclaim's own word; a report that disagrees is not ready.
    ready: r.blockers === 0 && !fails.length,
    why: fails.length ? fails.map((c) => c.text) : r.blockers ? ["crew-reclaim found a blocker it did not name"] : [],
    force: can ? names : null,
    keeps: can ? fails.map((c, i) => kept(names[i], c.text, branch)) : [],
    bytes: bytes(r.size),
  };
}

/** A check that gave no report. */
export const unknown = (e: unknown): Verdict => ({ ready: false, why: [`Couldn't check it: ${String(e)}`], force: null, keeps: [], bytes: 0 });

const UNITS = "BKMGTP";
/** du's size ("2.1G", " 184M") in bytes; 0 for one that does not read. */
export function bytes(size: string | null): number {
  const m = /^\s*([\d.]+)\s*([BKMGTP])/i.exec(size ?? "");
  return m ? Number(m[1]) * 1024 ** UNITS.indexOf(m[2].toUpperCase()) || 0 : 0;
}
export function human(n: number): string {
  let i = 0;
  while (n >= 1000 && i < UNITS.length - 1) (n /= 1024), i++;
  return `${n >= 10 || i === 0 ? Math.round(n) : Math.round(n * 10) / 10} ${i ? UNITS[i] + "B" : "B"}`;
}

/** How one went: what crew-reclaim said it did, or what stopped it. */
export type Outcome = { row: Row; ok: boolean; bytes: number; steps: Step[]; /** Its ignored files were moved, so they still take space. */ moved: boolean };

/** The folder its copies went to, from what the run said. */
export const copyAt = (steps: Step[]): string | null => steps.map((s) => /^what was kept is listed in (.+)\/manifest\.json$/.exec(s.text)?.[1]).find(Boolean) ?? null;

export function sum(all: Outcome[]): { went: number; bytes: number; moved: boolean; copies: { branch: string; at: string }[]; stayed: { branch: string; why: string }[] } {
  const ok = all.filter((o) => o.ok);
  return {
    went: ok.length,
    bytes: ok.reduce((n, o) => n + o.bytes, 0),
    moved: ok.some((o) => o.moved),
    // One that stopped half way may have moved files already.
    copies: all.flatMap((o) => { const at = copyAt(o.steps); return at ? [{ branch: o.row.branch, at }] : []; }),
    stayed: all.filter((o) => !o.ok).map((o) => ({
      branch: o.row.branch,
      why: o.steps.filter((s) => s.kind === "error").map((s) => s.text).join("; ") || "crew-reclaim stopped without saying why",
    })),
  };
}
