// What ⌘K says under a GitHub pull request, branch or commit about its
// Lookout review: the ones on this Mac, each a press from the Lookout tab, or
// that there is none and a press that starts one. Looking is free and local;
// a review runs Claude, so only a press starts it, and it says so first.
import { invoke } from "./chat_transport";
import { whenText, type PageRef } from "./chat_files_model";
import { el, pressButton } from "./chat_online_view";
import { RUN_DEFAULTS } from "./review";

/** review_app.rs Covering and Coverings. */
type Covering = { key: string; title: string; state: "running" | "failed" | "done"; open: Record<string, number>; updated: number; merged: number | null; behind: number | null };
type Coverings = { list: Covering[]; more: number };
type Known = { at: number; a?: Coverings; error?: string; starting?: boolean; refused?: string };

/** How long an answer is shown before it is looked up again. */
const FOR_MS = 5000;
/** A row passed over on the way to another is not looked up. */
const REST_MS = 90;
const SEVERITIES = ["blocker", "major", "minor", "nit"];

/** What a GitHub page is, when it can be reviewed: an issue cannot. */
export const reviewable = (r: PageRef): string =>
  r.kind !== "github" ? "" : /\/pull\/\d+$/.test(r.url) ? "pull request" : r.url.includes("/tree/") ? "branch" : r.url.includes("/commit/") ? "commit" : "";

const stateText = (c: Covering): string => {
  if (c.state === "running") return "Running now";
  const open = SEVERITIES.filter((s) => c.open[s]).map((s) => `${c.open[s]} ${s}`).join(", ");
  return [
    c.state === "failed" ? "Did not finish" : open ? `${open} open` : "No open findings",
    whenText(c.updated * 1000, Date.now()),
    c.behind ? `${c.behind} commit${c.behind === 1 ? "" : "s"} since` : "",
  ].filter(Boolean).join(" · ");
};

export class PaletteLookout {
  private box = el("div", "pal-lo");
  private known = new Map<string, Known>();
  private cur: PageRef | null = null;
  private timer = 0;

  /** `go` shows a review; `news`, that what is said here changed. */
  constructor(private host: { go(key: string): void; news(): void }) {}

  /** ⌘K opened or closed: what was known may be old. */
  forget(): void {
    clearTimeout(this.timer);
    this.cur = null;
    for (const [url, k] of this.known) if (!k.starting) this.known.delete(url);
  }

  /** The block for page `r`, looked up once the person rests on it. */
  of(r: PageRef | null): Node[] {
    clearTimeout(this.timer);
    this.cur = r && reviewable(r) ? r : null;
    if (!this.cur) return [];
    const k = this.known.get(this.cur.url);
    if (!k || (!k.starting && Date.now() - k.at > FOR_MS)) this.timer = window.setTimeout(() => void this.look(r!), REST_MS);
    this.paint();
    return [this.box];
  }

  private async look(r: PageRef): Promise<void> {
    const had = this.known.get(r.url);
    const ask = { url: r.url, branch: reviewable(r) === "pull request" ? r.snippet : "", subject: reviewable(r) === "commit" ? r.title : "" };
    const got: Known = await invoke<Coverings>("review_of", ask).then((a) => ({ at: Date.now(), a }), (e) => ({ at: Date.now(), error: String(e) }));
    // A press made meanwhile says more than what was there before it.
    if (this.known.get(r.url)?.starting) return;
    this.known.set(r.url, { ...got, refused: had?.refused });
    this.changed(r);
  }

  private changed(r: PageRef): void {
    if (this.cur?.url !== r.url) return;
    this.paint();
    this.host.news();
  }

  /** What ⌘↵ does for page `r` now, in words, or "". */
  press(r: PageRef): string {
    const k = this.known.get(r.url);
    if (!reviewable(r) || !k?.a || k.starting) return "";
    return k.a.list.length ? "open its review" : this.main(r) ? "" : "start a review";
  }

  act(r: PageRef): void {
    if (!this.press(r)) return;
    const first = this.known.get(r.url)?.a?.list[0];
    if (first) this.host.go(first.key);
    else void this.start(r);
  }

  /** What the block says, for a screen reader: its buttons are ⌘↵'s. */
  says(): string {
    return this.cur ? [...this.box.querySelectorAll("b, p")].map((e) => e.textContent).join(". ") : "";
  }

  /** The default branch has nothing to be compared with. */
  private main = (r: PageRef): boolean => r.detail.includes(" · default branch");

  private async start(r: PageRef): Promise<void> {
    const k = this.known.get(r.url);
    if (!k || k.starting) return;
    Object.assign(k, { starting: true, refused: undefined });
    this.changed(r);
    try {
      const id = await invoke<string>("review_start", { input: r.url, ...RUN_DEFAULTS });
      // Closed, or on another row, by now: the review runs, and the person stays.
      const here = this.cur?.url === r.url;
      this.known.delete(r.url);
      if (here) this.host.go(`job:${id}`);
    } catch (e) {
      this.known.set(r.url, { ...k, starting: false, at: 0, refused: String(e) });
      this.changed(r);
    }
  }

  private paint(): void {
    const r = this.cur;
    if (!r) return;
    const k = this.known.get(r.url);
    const what = reviewable(r);
    const head = (text: string) => el("b", "", text);
    if (!k) return this.box.replaceChildren(el("p", "", "Looking for its Lookout review…"));
    if (k.error) return this.box.replaceChildren(head("Lookout"), el("p", "", `Couldn't look for a review: ${k.error}`));
    const [first, ...rest] = k.a?.list ?? [];
    if (first) {
      const other = (c: Covering) => {
        const b = el("button", "pal-lo-other");
        b.type = "button";
        b.tabIndex = -1;
        b.append(el("span", "", c.title), el("small", "", stateText(c)));
        b.addEventListener("click", () => this.host.go(c.key));
        return b;
      };
      const more = k.a!.more;
      return this.box.replaceChildren(
        head(first.merged ? `Lookout review of PR #${first.merged}, which this commit merged` : "Lookout review"),
        el("p", "pal-lo-title", first.title),
        el("p", first.state, stateText(first)),
        pressButton("Open the review", "⌘↵", () => this.host.go(first.key), "quiet"),
        ...(rest.length ? [el("p", "", "Earlier ones"), ...rest.map(other)] : []),
        ...(more ? [el("p", "", `${more} older`)] : []),
      );
    }
    if (this.main(r)) return this.box.replaceChildren(head("No Lookout review"), el("p", "", "This is the default branch, so there is nothing to compare it with. Its commits can be reviewed."));
    const go = pressButton(k.starting ? "Starting…" : k.refused ? "Try again" : "Start a review", "⌘↵", () => void this.start(r));
    go.disabled = !!k.starting;
    this.box.replaceChildren(
      head(k.refused ? "The review did not start" : `No Lookout review of this ${what} on this Mac`),
      el("p", "", k.refused ?? `One reviewer reads ${what === "commit" ? "what it changed" : "its changes"} at ${RUN_DEFAULTS.depth} depth, and you watch in the Lookout tab. It uses your Claude usage, more for a bigger diff.`),
      go,
    );
  }
}
