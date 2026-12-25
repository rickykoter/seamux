// A worktree's pull requests in the Wake (plan dock-many-prs): crew-sync's
// list (crew-core prs.rs, served by the wake_prs command), grouped as the
// Dock's pills count them. Pure: no DOM, so prs_probe.ts runs it in Node.

export type Check = { name: string; url: string };
export type Counts = { fail: number; run: number; pass: number; gate: number; unseen?: number };
export type Pr = {
  n: number;
  url: string;
  title: string;
  state: "open" | "draft" | "merged" | "closed" | string;
  review?: string;
  conflict?: boolean;
  branch?: string;
  updatedAt?: string;
  checks: Counts | null;
  failing?: Check[];
  gating?: Check[];
  /** The group crew-sync filed it in (crew-core prs.rs `group`): the one
   *  rule the Dock's pills count by. groupOf falls back to its copy. */
  group?: string;
  /** A merged PR's merge commit, when and into what (plan landing). */
  merge?: { sha: string; at: string; base: string };
};

/** The Wake's groups, in the order they show. */
export const GROUPS = ["you", "people", "draft", "open", "done"] as const;
export type Group = (typeof GROUPS)[number];
const n = (c: Counts | null, k: keyof Counts): number => (c && typeof c[k] === "number" ? (c[k] as number) : 0);

/** Where a PR is filed: crew-sync's own word when the file has it, else
 *  the same rule as crew-core's `group`, for a list written before it. */
export function groupOf(pr: Pr): Group {
  if ((GROUPS as readonly string[]).includes(pr.group ?? "")) return pr.group as Group;
  if (pr.state === "merged" || pr.state === "closed") return "done";
  const draft = pr.state === "draft";
  const red = n(pr.checks, "fail") > 0;
  if (!draft && (red || pr.conflict || pr.review === "CHANGES_REQUESTED")) return "you";
  if (draft && red) return "draft";
  if (n(pr.checks, "gate") > 0 || (!draft && pr.review === "REVIEW_REQUIRED")) return "people";
  return draft ? "draft" : "open";
}

/** "5m", "2h", "3d": how long since the PR last changed. */
export function age(iso: string | undefined, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  const m = Math.max(0, Math.round((now - t) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/** The PR a Wake row's URL names, by its canonical /pull/N URL. */
export function byUrl(prs: Pr[]): Map<string, Pr> {
  const out = new Map<string, Pr>();
  for (const p of prs) {
    const m = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.exec(p.url);
    if (m) out.set(m[0], p);
  }
  return out;
}

/** A row badge's word for a PR: its state, and red when a check failed. */
export function badgeOf(pr: Pr): { text: string; cls: string } {
  if (pr.state === "merged" || pr.state === "closed") return { text: pr.state, cls: "done" };
  const g = groupOf(pr);
  const cls = n(pr.checks, "fail") > 0 ? "bad" : g === "you" ? "ask" : g === "people" ? "wait" : "ok";
  return { text: pr.state, cls };
}
