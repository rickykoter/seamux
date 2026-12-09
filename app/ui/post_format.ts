/**
 * Preview formatting for GitHub PR reviews, matching lookout/lib/github.mjs
 * (commentText + reviewBody) for standard inline reviews. Multi-head splits
 * and HTTP 422 folded retries are handled by lookout at post time.
 */

export const LOOKOUT_URL = "https://github.com/rickykoter/seamux/tree/main/lookout";
const MAX_BODY = 4000;
const clip = (s: string): string => s.slice(0, MAX_BODY);

export type PostPreviewItem = {
  id: string;
  file: string;
  line: number;
  severity?: string;
  category?: string;
  verdict?: string;
  summary: string;
  short_summary?: string;
  failure_scenario?: string;
};

const SEV_META: Record<string, { alert: string; label: string }> = {
  blocker: { alert: "CAUTION", label: "Blocker" },
  major: { alert: "WARNING", label: "Major" },
  minor: { alert: "NOTE", label: "Minor" },
  nit: { alert: "TIP", label: "Nit" },
};
const SEV_ORDER = ["blocker", "major", "minor", "nit"];
const TABLE_FOLD_AT = 6;

const quoteLines = (s: string): string =>
  s.trim().split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");

const tableCell = (s: string): string =>
  s.replace(/\r?\n+/g, " ").replace(/\|/g, "\\|").trim();

export function formatCommentPreview(item: PostPreviewItem, note = ""): string {
  const extra = note.trim();
  if (!item.id.startsWith("f")) {
    const base = item.summary.trim();
    return clip(extra ? (base ? `${base}\n\n${extra}` : extra) : base);
  }
  const sev = item.severity ?? "";
  const meta = SEV_META[sev] ?? { alert: "NOTE", label: sev ? sev[0].toUpperCase() + sev.slice(1) : "Finding" };
  const cat = item.category || "correctness";
  const verdict = item.verdict === "CONFIRMED" ? " · *confirmed*" : item.verdict === "PLAUSIBLE" ? " · *plausible*" : "";
  const head = `**${meta.label}** · \`${cat}\`${verdict}`;
  const summary = item.summary.trim();
  const lines = [`> [!${meta.alert}]`, `> ${head}`];
  if (summary) lines.push(">", quoteLines(summary));
  let body = lines.join("\n");
  if (item.failure_scenario) body += `\n\n**Failure scenario:** ${item.failure_scenario.trim()}`;
  if (extra) body = `${extra}\n\n${body}`;
  return clip(body);
}

export function formatReviewBodyPreview(items: PostPreviewItem[], intro = ""): string {
  const parts: string[] = [];
  const lead = intro.trim();
  if (lead) parts.push(lead);
  const findings = items.filter((x) => x.id.startsWith("f"));
  const comments = items.filter((x) => !x.id.startsWith("f"));
  const counts = [
    ...SEV_ORDER.map((s) => [s, findings.filter((f) => f.severity === s).length] as const)
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${s}`),
    comments.length ? `${comments.length} comment${comments.length === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  const rows = items.map((x) => {
    const isF = x.id.startsWith("f");
    const meta = isF ? (SEV_META[x.severity ?? ""] ?? { label: x.severity || "Finding" }) : { label: "Comment" };
    const raw = isF ? (x.short_summary || x.summary || "") : (x.summary || "");
    const brief = tableCell(raw);
    const shown = brief.length > 90 ? `${brief.slice(0, 89)}…` : brief;
    return `| **${meta.label}** | \`${tableCell(x.file)}:${x.line || 1}\` | ${shown} |`;
  });
  const table = `| Severity | Location | Summary |\n| :--- | :--- | :--- |\n${rows.join("\n")}`;
  const summaryLine = counts.length ? counts.join(" · ") : `${items.length} item${items.length === 1 ? "" : "s"}`;
  const body =
    items.length > TABLE_FOLD_AT
      ? `<details>\n<summary>${items.length} items in this review (${summaryLine})</summary>\n\n${table}\n\n</details>`
      : `${summaryLine}\n\n${table}`;
  parts.push(`### Lookout Review\n\n${body}`);
  const disclaimer = findings.length
    ? `<sub>Reviewed with [Lookout](${LOOKOUT_URL}) — AI-assisted findings were reviewed and curated before posting.</sub>`
    : `<sub>Posted with [Lookout](${LOOKOUT_URL}).</sub>`;
  parts.push(disclaimer);
  return parts.join("\n\n---\n\n");
}
