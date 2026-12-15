// Pure state and persona definitions for the chat composer's prompt-engineer
// menu (chat_prompt_menu.ts). Kept DOM-free and transport-free so Node runs
// chat_prompt_probe.ts directly against it.

export type Mindset = {
  /** Stable id shared with chat_prompt_app.rs. */
  id: string;
  /** Short label shown in the menu. */
  label: string;
  /** One-line summary of what this mindset augments. */
  blurb: string;
};

/** Curated prompt-engineering mindsets (keep ids in sync with chat_prompt_app.rs). */
export const MINDSETS: readonly Mindset[] = [
  {
    id: "prompt-engineer",
    label: "Prompt Engineer",
    blurb: "Sharpen clarity, context, constraints & output format",
  },
  {
    id: "software-engineer",
    label: "Software Engineer",
    blurb: "Architecture, edge cases, invariants, trade-offs & tests",
  },
  {
    id: "frontend-developer",
    label: "Frontend Developer",
    blurb: "Components, responsive states, a11y & DOM perf",
  },
  {
    id: "designer",
    label: "Designer",
    blurb: "User flows, visual hierarchy, friction, states & copy",
  },
  {
    id: "product-manager",
    label: "Product Manager",
    blurb: "User value, MVP scope, metrics, risks & acceptance",
  },
  {
    id: "game-developer",
    label: "Game Developer",
    blurb: "Game loops, state machines, frame budgets & feel",
  },
  {
    id: "security-engineer",
    label: "Security Engineer",
    blurb: "Threat model, trust boundaries, validation & least privilege",
  },
  {
    id: "qa-engineer",
    label: "QA / Test Engineer",
    blurb: "Boundary values, negative paths, races & verification",
  },
  {
    id: "technical-writer",
    label: "Technical Writer",
    blurb: "Audience, structure, plain prose & concrete examples",
  },
];

/** Look up a mindset by id. */
export function mindsetById(id: string): Mindset | undefined {
  return MINDSETS.find((m) => m.id === id);
}

/** The last rewrite applied to a chat's draft, so the person can undo it. */
export type PromptHistory = {
  original: string;
  rewritten: string;
  mindset: string;
};

/** Whether the menu should offer "Restore original draft". Never offered on
 *  an empty composer or when the draft already matches the original. */
export function canUndoRewrite(history: PromptHistory | null | undefined, current: string): boolean {
  if (!history) return false;
  const trimmed = current.trim();
  if (!trimmed) return false;
  return trimmed !== history.original.trim();
}

/** Whether a rewrite can be started right now. */
export function canStartRewrite(draft: string, busy: boolean, off: boolean, cmdMode: boolean): boolean {
  return !busy && !off && !cmdMode && draft.trim().length > 0;
}

/** Whether an in-flight rewrite result is safe to apply without clobbering
 *  a switched pane, command mode, an ended chat, or user edits made meanwhile. */
export function shouldApplyRewrite(sameSurface: boolean, cmdMode: boolean, off: boolean, currentDraft: string, originalDraft: string): boolean {
  return sameSurface && !cmdMode && !off && currentDraft === originalDraft;
}

/** Tooltip text for the prompt-engineer button. */
export function buttonTitle(busy: boolean, activeMindset: string, hasDraft: boolean): string {
  if (busy) {
    const m = mindsetById(activeMindset);
    return m ? `Rewriting prompt as ${m.label}…` : "Rewriting prompt…";
  }
  if (!hasDraft) return "Prompt engineer: type a prompt, then pick a mindset to rewrite it";
  return "Prompt engineer: rewrite and augment this prompt with a mindset";
}
