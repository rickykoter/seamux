# app-real: the app's pages on its real backend

A harness for deep-plan's scenarios judge (`harnesses.app-real` in
`.seamux/scenarios.json`). It serves `app/ui` in a plain browser, as the
default harness does, but every Tauri call goes to the app's own Rust
commands and watchers instead of the demo mock. The seamux bridge runs them
on tauri's MockRuntime, with no window (`app/crates/seamux-app/src/bridge.rs`,
the dev-only `bridge` cargo feature). A scenario that sets `"harness":
"app-real"` is judged here.

```
 Chromium ──> vite ($PORT) ──> app/ui + docs/demo/app/bridge.js
                  │ /__bridge/invoke, /__bridge/events, /__bridge/health
                  v
             seamux bridge (seamux-app --features bridge, MockRuntime)
                  │ the real commands and watchers, on a temp HOME
                  v
     private tmux backend ── workspace "shop" ── lookout ── bin/gh ── fake gh
```

## What the judge gets

Everything is under the judge's temp HOME, so no person's store is read or
written. The harness exports these to the judge's shell:

| Name | What |
| --- | --- |
| `BASE_URL` | the app's pages |
| `BRIDGE_URL` | the bridge, through vite: `POST $BRIDGE_URL/invoke` with `{"cmd", "args"}` runs a command; `GET $BRIDGE_URL/events` streams events |
| `APP_REAL_WORLD` | the world folder (below) |
| `XDG_STATE_HOME`, `SEAMUX_BACKEND` | the app's tmux backend, for `tmux -S "$XDG_STATE_HOME/seamux/tmux.sock"` and its registry |
| `FAKE_GH_MAP` | what gh answers |
| `PLAYWRIGHT_BROWSERS_PATH` | the browser setup installed |

In the page, `window.__seamuxBridge` counts what came over the bridge:
`events` by name, `invokes` by command, `failed` by command, and whether the
event stream is `connected`.

## The world

setup.sh makes it fresh for every judging:

- `$APP_REAL_WORLD/shop`: a git repo on branch `feature`, with an origin
  (`$APP_REAL_WORLD/origin.git`) holding `main` and `feature`.
- The tmux backend's registry (`$XDG_STATE_HOME/seamux/workspaces.json`): one
  workspace, `shop`, with one pane, a plain `/bin/sh` in tmux session
  `seamux-7A1E0000-0000-4000-8000-0000000000A1`. No Claude runs.
- crew-sync's PR list for shop (`$XDG_CACHE_HOME/cmux-crew/prs-<md5 of the
  path>.json`): PR #42, `https://github.com/demo-shop/shop/pull/42`, open.
- `$FAKE_GH_MAP`: `{}`, so every gh call exits 1 until a scenario maps it.
  The format is lookout's fake gh's (`lookout/tools/fake-gh`): `{"<argv
  prefix>": {"stdout": ..., "status": 0}}`, the longest prefix wins, and a
  list for `stdout` answers one entry per call.
- `$APP_REAL_WORLD/gh.log`: every gh call, `{"at": <ms>, "argv": [...]}`, so
  a scenario can tell what the land watcher asked and when. The land watcher
  starts 25 s after the app, then looks every 30 s.
- `$APP_REAL_WORLD/bridge/banners.jsonl`: each banner the app would have
  shown, one JSON line each (`at`, `kind`, `title`, `body`, and the pane,
  workspace or review it points at).
- `$APP_REAL_WORLD/bridge.log`: what the bridge printed.
- A stub `crew-sandbox` in the crew home's bin (`bin/crew-sandbox`), so the
  New workspace form offers a sandbox. It makes no container. Its `up`
  records the worktree in crew-sandbox's registry
  (`$XDG_CACHE_HOME/cmux-crew/sandbox/roots`), as the real one does, so the
  app treats it as sandboxed; its `attach` runs a plain shell. Each call is a
  line in `$APP_REAL_WORLD/crew-sandbox.log`, `{"at": <ms>, "argv": [...]}`.

A scenario changes the world from the judge's shell: edits the gh map, adds
a pane (a tmux session on the socket and a registry entry), rewrites the PR
list, or makes commits in shop.

## Running it by hand

```
node docs/demo/app-real/smoke.mjs [screenshot.png]
```

runs setup and start the way the judge does, drives the page (it connects,
the Lookout tab lists PR #42, a new pane reaches the page as a `wall:frame`,
and the land watcher's `lookout gh listen` reaches the fake gh), saves a
screenshot, and tears down. The `app-real-smoke` recipe runs it.

## Notes

- The first run builds the bridge and the seamux CLI (several minutes) into
  `$HARNESS_CACHE/target`, a folder of their own under
  `~/.cache/deep-plan/harness/`, never the app's own `app/target`: a build
  there could be the shipped app, which opens a real window. Later runs are
  incremental. npm's cache and the browser are kept there too.
- The app's state folder is `$HOME/st`, kept short: a tmux socket's path
  must stay under 104 bytes, and the judge's temp HOME is already long.
- teardown stops the world's tmux server and anything started from its
  `seamux` CLI (the intent server and crew-sync outlive the bridge).
- Channels are not carried: `new_ws_create` and the native terminal
  (`pty_attach`) do not work here.
