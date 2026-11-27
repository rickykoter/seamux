// The watch on a shipped PR (ship-watch; ADR: the watch is a Claude session
// looping on a deterministic deep-plan watch next). Everything here is rule
// bound: the same PR state gives the same labels and the same words, whatever
// model runs the session. The session only adds judgment (a fix, a merge of
// the base resolved by hand, a reply to a design question).
//
// The labels (ADR: diagnose labels from the checks API). A red check on the
// PR's head is compared by name with main's tip, read from GitHub's checks
// API so any CI counts, and rerun once per commit where its CI allows:
//
//   main's tip      rerun            label
//   red             (none)           main fails too   said, never fixed
//   pending/absent  (none)           wait, then main unknown after the wait
//   green           passed           flaky            said, counted per check
//   green           red again        the PR's own     fixed only at fix and up
//   green           cannot rerun     the PR's own     said not rerun
//
// The comparison is by check name only: a check red on main for another
// reason still reads as main's. Failures are never compared test by test.

export const LABELS = {
  main: "main fails too",
  flaky: "flaky",
  own: "the PR's own",
  unknown: "main unknown",
};
// How long a red check waits on main's tip, pending or absent, before it is
// labelled main unknown.
export const BASE_WAIT_MS = 30 * 60 * 1000;

// One red check's label, or the step to take before it has one.
//   base     main's tip: "fail" | "pass" | "pending" | "absent"
//   rerun    this commit's one rerun: "none" (not yet) | "pending" | "pass"
//            | "fail" | "cannot" (its CI is not rerun from here)
//   waited   ms since this check was first seen red with main unsettled
// Returns { label, next, note }: label is a LABELS key or null; next is
// "rerun", "wait" or "" once labelled.
export function classify({ base, rerun = "none", waited = 0 }) {
  if (base === "fail") return { label: "main", next: "", note: "" };
  if (base !== "pass") {
    if (waited < BASE_WAIT_MS) return { label: null, next: "wait", note: `main's tip has ${base === "pending" ? "not finished" : "no"} check of this name` };
    return { label: "unknown", next: "", note: `main's tip still had ${base === "pending" ? "it running" : "no check of this name"} after ${Math.round(BASE_WAIT_MS / 60000)} minutes` };
  }
  if (rerun === "none") return { label: null, next: "rerun", note: "" };
  if (rerun === "pending") return { label: null, next: "wait", note: "its rerun is running" };
  if (rerun === "pass") return { label: "flaky", next: "", note: "it passed on its one rerun" };
  if (rerun === "cannot") return { label: "own", next: "", note: "its CI is not rerun from here, so it was not rerun" };
  return { label: "own", next: "", note: "it failed again on its one rerun, and main's tip is green" };
}

// main's tip as classify reads it, for one check name, from checksAt's rows
// for the tip (null when main's checks could not be read: absent).
export function baseState(baseRows, name) {
  if (!baseRows) return "absent";
  const r = baseRows.find(x => x.check === name);
  return r ? r.bucket : "absent";
}
