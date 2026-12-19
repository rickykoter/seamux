// Small modal prompt to rename a workspace (sets its sticky custom_title via
// workspace_rename). Shared by the Dock's board ⋯ menu, the Sheet's ⋯ menu,
// and bare /rename in a chat composer.
import { invoke } from "@tauri-apps/api/core";
import { say } from "./tuck";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Open a modal dialog to rename `ws` (workspace id or folder path), pre-filled
 *  with `currentName`. Resolves to the saved name, or null if cancelled. */
export function promptRenameWorkspace(ws: string, currentName: string): Promise<string | null> {
  return new Promise((resolve) => {
    const root = el("div", "newws");
    const card = el("form", "newws-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", "Rename workspace");
    card.noValidate = true;

    const head = el("header", "newws-head");
    head.append(el("b", "", "Rename workspace"), el("span", "newws-hint", "stays sticky across branches and plans"));

    const input = el("input", "newws-name");
    input.type = "text";
    input.autocomplete = "off";
    input.value = currentName;
    input.placeholder = "workspace name";
    input.setAttribute("aria-label", "Workspace name");

    const row = el("label", "newws-row");
    row.append(el("span", "newws-label", "Name"), input);

    const err = el("p", "newws-say bad");
    err.hidden = true;

    const cancel = el("button", "sheet-btn");
    cancel.type = "button";
    cancel.append("Cancel", el("kbd", "newws-key", "esc"));

    const save = el("button", "sheet-btn newws-go");
    save.type = "submit";
    save.append("Rename", el("kbd", "newws-key", "↵"));

    const foot = el("footer", "newws-foot");
    foot.append(cancel, save);

    card.append(head, row, err, foot);
    root.append(card);

    let busy = false;
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      root.remove();
      resolve(value);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!busy) finish(null);
      } else if (!card.contains(e.target as Node)) {
        e.stopImmediatePropagation();
      }
    };

    card.addEventListener("keydown", (e) => e.stopPropagation());
    root.addEventListener("click", (e) => {
      if (e.target === root && !busy) finish(null);
    });
    cancel.addEventListener("click", () => {
      if (!busy) finish(null);
    });
    card.addEventListener("submit", (e) => {
      e.preventDefault();
      if (busy) return;
      const next = input.value.trim();
      if (!next) {
        err.textContent = "Enter a workspace name.";
        err.hidden = false;
        input.focus();
        return;
      }
      if (next === currentName.trim()) {
        finish(next);
        return;
      }
      busy = true;
      input.disabled = true;
      cancel.disabled = true;
      save.disabled = true;
      save.textContent = "Renaming…";
      err.hidden = true;
      void invoke<string>("workspace_rename", { ws, title: next }).then(
        (saved) => {
          say(`Renamed workspace to ${saved}`);
          finish(saved);
        },
        (reason) => {
          busy = false;
          input.disabled = false;
          cancel.disabled = false;
          save.disabled = false;
          save.replaceChildren("Rename", el("kbd", "newws-key", "↵"));
          err.textContent = String(reason);
          err.hidden = false;
          input.focus();
        },
      );
    });

    document.addEventListener("keydown", onKey, true);
    document.body.append(root);
    input.focus();
    input.select();
  });
}
