// How a chat shows what Claude is doing: the sea across the status row
// (chat_sea.css), or the quiet look, one small scene beside the word
// (chat_sea_quiet.css). One choice for every chat, kept across restarts. It
// goes on the page's root as data-sea, so a switch only shows and hides:
// nothing is rebuilt, and a turn under way carries on.
const KEY = "seamux.sea";

function saved(): boolean {
  try {
    return localStorage.getItem(KEY) === "quiet";
  } catch {
    return false;
  }
}

function apply(on: boolean): void {
  if (on) document.documentElement.dataset.sea = "quiet";
  else delete document.documentElement.dataset.sea;
}

/** Whether the quiet look is on. */
export function quietSea(): boolean {
  return document.documentElement.dataset.sea === "quiet";
}

export function setQuietSea(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, "quiet");
    else localStorage.removeItem(KEY);
  } catch {
    // Storage refused: the choice lasts until the app restarts.
  }
  apply(on);
}

apply(saved());
