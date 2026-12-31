// The board's click targets. PUSHED with every update, like the renderer, and for
// the same reason: nothing may depend on a script being resident in the page.
//
// Restores the affordances the Swift sidebar had. Its taxonomy, which this mirrors:
//
//   whole row            show the workspace in the app      -> a=row
//   chipJump             show the workspace in the app      -> a=jump
//   PR number            openURL(pr.url)                   -> a=pr
//   CI chip              openURL(pr.url + "/checks")       -> a=checks
//   branch text          crew-code on the row's worktree   -> a=code
//   reclaim chip         the app's wizard (asks before deleting) -> a=reclaim
//   plan / review        the plan's page                   -> a=plan
//   go N                 deep-plan go N --by human         -> a=go&x=N
//   parent goes · inc N  the same go, on a delegated child    -> a=go&x=N
//   sandbox chip         crew-sandbox up / down            -> a=sandbox-up|-down
//   the sync clock       crew-sync                         -> a=sync
//   resume when it resets the framing app's resume_set      -> a=resume&x=on|off
//                        (the ⋯ menu item, and the armed chip's disarm)
//   sub-agent / run row  its transcript or run page           -> a=agent|run&x=<id>
//   All agents, +N more  the session page, /runs/<session>     -> a=runs&x=<session>
//                        (framed by an app that says it can: its Sheet)
//
// One verb never leaves the page: a=fold, on a card's caret. It folds or
// unfolds the card in place and sends nothing. Where a click lands decides
// what it does:
//
//   the caret               fold / unfold                -> a=fold
//   the header              jump, folded or not          -> a=jump
//     (no workspace: fold / unfold instead)              -> a=fold
//   a folded card, anywhere unfold
//   an unfolded card's body select the workspace         -> a=row
//
// What was folded by hand lives on #rows as data-fold, id -> [open, tier],
// which render.js reads on the next push so the choice holds.
//
// Two ways an element declares itself a target:
//   data-a="verb" [data-x="arg"]   explicit -- branch, PR, every signal chip
//   a .chip whose LABEL is in MAP  the tier action row, which has no attributes
// The NEAREST one to the click wins. A child's filled button sits inside its
// header, which is itself a target (toggle); the button must fire its own verb.
//
// Two structural constraints, both learned the hard way:
//
//   Delegation is not a style choice. __boardRender replaces #rows.innerHTML on
//   every push, so a listener bound to a row or a chip is destroyed by the next
//   update. #rows itself survives, so ONE listener there survives with it.
//
//   The install must be idempotent across pushes without using `window` -- the
//   pushed script may run in an isolated world that does not share it. The guard
//   is an attribute on the DOM, the one thing both worlds see. Without it every
//   push would add another listener and one click would fire N commands.
function __boardIntent(cfg) {
  // Bump when the handler's behaviour changes. A plain boolean guard was an
  // upgrade trap: it stopped a push from re-attaching, so a page that was wired
  // once kept running the OLD handler forever and a fix could not reach it
  // without reloading the surface. Versioning the guard lets a push install a
  // newer handler, and the check inside the listener retires the older one --
  // which is why removeEventListener is not needed (and not possible: the old
  // function is not reachable from here).
  var V = "29";
  // In a page of its own, or (cfg.root) inside the regatta app's page: cfg.root
  // holds its elements, cfg.mount takes its toast and styles, and cfg.app
  // carries what a frame sends by postMessage and fetch (tell, act, listen).
  var R = cfg.root || document;
  var host = R.getElementById("rows");
  if (!host) return "no #rows";

  // ---- affordance ------------------------------------------------------
  // Injected here rather than into board.html so that the page stays inert and
  // its probe contract is untouched. Versioned like the listener: a page wired
  // by an older handler keeps its <style> element, and its rules are replaced.
  var st = R.getElementById("intent-css");
  if (!st) {
    st = document.createElement("style");
    st.id = "intent-css";
    (cfg.mount || document.head).appendChild(st);
  }
  if (st.getAttribute("data-v") !== V) {
    st.setAttribute("data-v", V);
    st.textContent =
      ".row{cursor:pointer}" +
      ".row:not(.inert):hover{background:var(--bg-hover)}" +
      ".row:not(.inert):active{background:var(--bg-press)}" +
      ".chip{cursor:pointer}" +
      ".chip:hover{filter:brightness(1.35);text-decoration:underline}" +
      ".chip.hit,.wk.hit{opacity:.45}" +
      ".wk.ok{box-shadow:inset 0 0 0 1px var(--done)}" +
      ".wk.bad{box-shadow:inset 0 0 0 1px var(--wilt)}" +
      ".chip.ok{box-shadow:inset 0 0 0 1px var(--done)}" +
      ".chip.bad{box-shadow:inset 0 0 0 1px var(--wilt)}" +
      // A delegated child's go: its parent is expected to give it, so it is
      // muted, never filled or breathing -- but still a button a person can
      // press. render.js titles an unknown label with the label itself.
      '.row .chip.chip[title^="parent goes"]{background:transparent;border-color:var(--muted-edge);' +
      'color:var(--muted-tx);font-weight:500;animation:none}' +
      "#stamp{cursor:pointer}#stamp:hover{text-decoration:underline}" +
      // A child sits on its family's darker well; hover lifts it from there.
      ".kids>.row.kid:not(.inert):hover{background:var(--bg-kid-hover)}" +
      ".kidhd.hit{opacity:.6}" +
      // A fold header is a target even on an inert card: a family's shell.
      "[data-a=fold]{cursor:pointer}" +
      // A row that cannot be acted on must not pretend otherwise: no pointer
      // and no hover. It keeps its card ground -- a family's shell card is
      // inert and is still a card.
      ".row.inert{cursor:default}" +
      // Framed by the regatta app: the workspace the app shows beside the board.
      // One ring in the focus colour on every card, and a lifted ground. A
      // ring in the worktree's own colour was teal on one card, green on a
      // merged one and amber on an amber card, so "shown" read as a state;
      // the worktree's colour stays in the card's corner wash.
      // Inset (-3px), so a card that needs you keeps its amber hairline outside
      // with a line of ground between: "here" and "needs you" stay two strokes.
      // The ground is background-color, so the card's corner wash stays.
      ".row.appsel{outline:2px solid var(--focus);outline-offset:-3px;background-color:var(--sel-body)}" +
      // A child in its family's well: the same ring, rounded, inset less, and
      // padded so it never runs over the child's badge or its held line.
      ".kids>.row.kid.appsel{outline-offset:-2px;border-radius:7px;padding:0 7px;margin:2px -5px}" +
      // Its header is a title bar: darker than the card, edge to edge. The
      // header reaches out over the row's padding (--hp-y, --hp-x, the padding
      // each kind of row has) and pads back by the same, so nothing moves when
      // the app switches. Folded, the header is the whole card.
      ".row.appsel{--hp-y:6px;--hp-x:9px}.row.appsel.quiet{--hp-y:3px}" +
      "#rows details.away>.row.appsel{--hp-y:3px;--hp-x:5px}.kids>.row.kid.appsel{--hp-y:0px;--hp-x:7px}" +
      ".row.appsel>.top{background:var(--sel-head);margin:calc(-1*var(--hp-y)) calc(-1*var(--hp-x)) -3px;" +
      "padding:var(--hp-y) var(--hp-x) 3px;border-radius:9px 9px 0 0}" +
      ".row.appsel.fd:not(.open)>.top{margin-bottom:calc(-1*var(--hp-y));padding-bottom:var(--hp-y);border-radius:9px}" +
      ".row.appsel.quiet>.top{border-radius:7px 7px 0 0}.row.appsel.quiet.fd:not(.open)>.top{border-radius:7px}" +
      "#rows .kids>.row.kid.appsel>.kidhd{margin-bottom:0;padding-bottom:0;border-radius:6px}" +
      // Hovered or pressed, the lift lies over the dark rather than replacing it;
      // on the fold gutter the header stays as it is.
      ".row.appsel>.top.jumps:hover{background:linear-gradient(var(--hover-a),var(--hover-a)),var(--sel-head)}" +
      ".row.appsel>.top.jumps.hit{background:linear-gradient(var(--hover-c),var(--hover-c)),var(--sel-head)}" +
      ".row.appsel>.top.jumps:has(>.caret:hover),#rows details.away>.row.appsel>.top.jumps:hover{background:var(--sel-head)}" +
      // Why a click failed, for a few seconds: the red flash alone said nothing.
      "#intent-toast{position:fixed;left:12px;right:12px;bottom:12px;z-index:50;padding:8px 12px;" +
      "border-radius:6px;background:var(--toast-bg);border:1px solid var(--wilt);color:var(--toast-tx);font:12px/1.4 system-ui,sans-serif;" +
      "pointer-events:none}#intent-toast[hidden]{display:none}";
  }

  // ---- the chip vocabulary --------------------------------------------
  // Keys are the labels the collector emits. A label with no entry here is left
  // unclickable rather than guessed at, so a new chip is inert, never wrong.
  var MAP = {
    "jump": "jump", "diff": "diff", "pr": "pr", "checks": "checks",
    "plan": "plan", "review": "plan", "take the check": "take the check",
    "reclaim": "reclaim", "close plan": "close plan", "code": "code",
    "archive": "archive", "wake": "wake", "prs": "prs"
  };

  // The verbs the app answers itself when it frames the board, and what it shows.
  var SHOWN = { "row": "any", "jump": "any", "plan": "plan", "take the check": "plan", "wake": "wake" };

  function target(el) {
    // The nearest target to the click wins, explicit or chip: a family child's
    // filled button sits inside its header, which is itself a target (toggle),
    // and the button must fire its own verb. On the element it lands on, an
    // explicit data-a beats the label -- that is how the branch, the PR number
    // and every signal declare what they do, so a new target is one attribute
    // in render.js rather than a new entry in the table above, and it cannot
    // drift, because there is no label to match.
    // A ⋯ menu item with data-v is a card's verb moved there in the app
    // (render.js verbsOf): read by its label, as a chip is.
    var hit = el.closest && el.closest("[data-a], .chip, .tki[data-v]");
    // The open ⋯ menu sits inside the header, which jumps: a click on its
    // padding, between items, does nothing rather than switch workspace.
    var menu = el.closest && el.closest(".tkm");
    if (menu && !(hit && hit.closest(".tkm") === menu)) return null;
    if (hit && hit.getAttribute("data-a")) {
      return { a: hit.getAttribute("data-a"),
               x: hit.getAttribute("data-x") || "", el: hit };
    }
    var chip = hit;
    if (chip) {
      // A menu verb names its verb in data-v; its words are for reading.
      var label = (chip.getAttribute && chip.getAttribute("data-v")) || (chip.textContent || "").trim();
      var m = /^(?:go|parent goes \u00b7 inc)\s+(\d+)$/.exec(label);
      if (m) return { a: "go", x: m[1], el: chip };
      if (MAP[label]) return { a: MAP[label], x: "", el: chip };
      return null;                       // an unknown chip stays inert
    }
    var row = el.closest && el.closest(".row");
    if (!row) return null;
    // Folded, the whole card opens; unfolded, its body is the card itself and
    // selects the workspace -- the caret is what folds it again.
    if (row.classList.contains("fd") && !row.classList.contains("open")) return { a: "fold", x: "", el: row };
    if (!row.classList.contains("inert")) return { a: "row", x: "", el: row };
    return null;
  }

  // Read at CLICK time, never captured in a closure. The listener is installed
  // once and outlives every push, but the server's port and token do NOT: the
  // port is claimed fresh whenever the server restarts. A handler that closed
  // over cfg kept talking to a dead port, and because the install guard stops a
  // later push from re-attaching, nothing would ever have corrected it -- clicks
  // just silently stopped. The DOM is the one place both the pushed script and
  // the resident listener can see.
  function live() {
    try { return JSON.parse(host.getAttribute("data-intent-cfg") || "{}"); }
    catch (e) { return {}; }
  }

  // Verbs the server answers by opening something outside the app (the
  // browser, VS Code): the app is told first, so it lets that app keep focus.
  var AWAY = { "pr": 1, "issue": 1, "jira": 1, "checks": 1, "code": 1 };

  function fire(t, rid) {
    var c = live();
    if (!c.port && !host.__app) return;
    if (AWAY[t.a]) tell({ crew: "away" });
    var url = "http://127.0.0.1:" + c.port + "/do?t=" + encodeURIComponent(c.token) +
      "&a=" + encodeURIComponent(t.a) + "&r=" + encodeURIComponent(rid) +
      "&x=" + encodeURIComponent(t.x || "");
    var el = t.el;
    el.classList.add("hit");
    function done(cls, why) {
      el.classList.remove("hit");
      if (!cls) return;
      el.classList.add(cls);
      // Long enough to see, short enough that the next push is not fighting it.
      setTimeout(function () { el.classList.remove(cls); }, 1200);
      if (why) say(el, why);
    }
    // In the app, the click goes to it, as /do's answer would come back.
    (host.__app ? host.__app.act(t.a, rid, t.x || "") : fetch(url).then(function (r) {
      // A refusal is JSON too ({error}); anything else is said by its status.
      return Promise.resolve().then(function () { return r.json(); }).then(function (j) { return j || {}; },
        function () { return { ok: false, detail: "the server answered " + r.status }; });
    }, function () { return null; }))
      .then(function (j) {
        // No answer at all: the server is not up. Say so on the element the
        // human just pressed; a silent no-op is the regression we are fixing.
        if (!j) return done("bad", "server not reachable");
        if (j.ok) return done("ok");
        done("bad", String(j.detail || j.error || "that did not work"));
      });
  }

  // Why a click failed: on the element (its title) and in a toast, for a few
  // seconds. The toast is outside #rows, so a push does not wipe it.
  var toastTimer = 0;
  function say(el, why) {
    // The title from before any failure is kept once, so a second failure
    // inside the 4s restores it, not the first failure's text.
    if (el.getAttribute("data-why") === null) el.setAttribute("data-title0", el.title || "");
    el.setAttribute("data-why", why);
    el.title = why;
    setTimeout(function () {
      if (el.getAttribute("data-why") !== why) return;
      el.title = el.getAttribute("data-title0") || "";
      el.removeAttribute("data-why");
      el.removeAttribute("data-title0");
    }, 4000);
    toast(why);
  }
  function toast(why) {
    var mount = cfg.mount || document.body;
    if (!mount || !document.createElement) return;
    var box = R.getElementById("intent-toast");
    if (!box) {
      box = document.createElement("div");
      box.id = "intent-toast";
      box.setAttribute("role", "status");
      mount.appendChild(box);
    }
    box.textContent = why;
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { box.hidden = true; }, 4000);
  }

  // Fold or unfold a card in place. The class flips now, so the card changes
  // under the pointer instead of on the next push; data-fold is what the next
  // push reads, and localStorage what the next page load reads (render.js).
  // A choice made on a card ⌘. is visiting ends the visit: the hand wins.
  // Sends nothing: the header is the jump.
  // The cards below slide to their new places (FLIP), and what opens fades
  // in once they have, so a fold never makes the board jump and nothing
  // draws over what is still moving. Only the board's own cards and its
  // section heads move: a child rides inside its card. One measure for a
  // whole batch (fold-all), so moves never stack. None of it under reduced motion.
  function flip(change) {
    var still = true;
    try { still = !window.matchMedia || window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { still = true; }
    var tops = [], before = [], tall = [], wasOpen = [];
    if (!still && host.querySelectorAll && host.animate) {
      tops = host.querySelectorAll(".row[data-id]:not([data-in]), #rows .sect");
      for (var i = 0; i < tops.length; i++) {
        var r0 = tops[i].getBoundingClientRect();
        before.push(r0.top);
        tall.push(r0.height);
        wasOpen.push(tops[i].classList.contains("open"));
      }
    }
    change();
    var MOVE = { duration: 180, easing: "cubic-bezier(.65,0,.35,1)" };
    for (var j = 0; j < tops.length; j++) {
      var r1 = tops[j].getBoundingClientRect();
      var dy = before[j] - r1.top, grew = r1.height - tall[j];
      if (Math.abs(dy) >= 2) tops[j].animate([{ transform: "translateY(" + dy + "px)" }, { transform: "none" }], MOVE);
      // A card that grew is shown at its old height and uncovered as the
      // cards below slide away, so its frame never runs down behind them.
      if (grew >= 2) {
        var rad = window.getComputedStyle ? window.getComputedStyle(tops[j]).borderTopLeftRadius || "0px" : "0px";
        // The clip stands 5px outside the top and sides, so the outer rings
        // (attend 1px, here 2px, both 4px) still show while it plays.
        var o = "round calc(" + rad + " + 5px))";
        tops[j].animate([{ clipPath: "inset(-5px -5px " + grew + "px -5px " + o }, { clipPath: "inset(-5px " + o }], MOVE);
      }
      var opened = !wasOpen[j] && tops[j].classList.contains("open") && tops[j].querySelectorAll ? tops[j].querySelectorAll(":scope>.fold, :scope>.kids") : [];
      for (var b = 0; b < opened.length; b++) if (opened[b].animate) opened[b].animate([{ opacity: 0 }, { opacity: 0, offset: 0.5, easing: "cubic-bezier(.23,1,.32,1)" }, { opacity: 1 }],
        { duration: 300 });
    }
  }
  function fold(row, rid) {
    flip(function () { foldNow(row, rid); });
  }
  function foldNow(row, rid) {
    var f = {};
    try { f = JSON.parse(host.getAttribute("data-fold") || "{}"); } catch (e) { f = {}; }
    if (!f || typeof f !== "object" || Array.isArray(f)) f = {};
    var open = !row.classList.contains("open");
    if (open) row.classList.add("open");
    else row.classList.remove("open");
    if ((host.getAttribute("data-peek") || "") === rid) host.setAttribute("data-peek", "");
    var now = Date.now();
    f[rid] = [open ? 1 : 0, row.getAttribute("data-k") || "", now, now];
    var out = JSON.stringify(f);
    host.setAttribute("data-fold", out);
    // Only this card's entry goes into the shared copy, so another board
    // page's choices for other cards stand (render.js merges by choice time).
    try {
      if (window.localStorage) {
        var all = {};
        try { all = JSON.parse(window.localStorage.getItem("crew.board.fold") || "{}") || {}; } catch (e) { all = {}; }
        all[rid] = f[rid];
        window.localStorage.setItem("crew.board.fold", JSON.stringify(all));
      }
    } catch (e) { /* the page's copy still holds */ }
    showFoldAll();
  }

  // The fold-all button: there while any card folds; it collapses while one
  // is open, else it expands.
  function showFoldAll() {
    var fa = R.getElementById("foldall");
    if (!fa) return;
    fa.hidden = !host.querySelector(".row.fd");
    fa.setAttribute("data-mode", host.querySelector(".row.fd.open") ? "collapse" : "expand");
  }

  // ⌘. in the app: open the card it jumped to for the visit, and when the
  // visit ends (the app shows another workspace, or any plain selection),
  // put back how that card was. render.js keeps a visited card open across
  // pushes and never saves the visit as a choice.
  function rowOf(id) {
    if (!host.querySelectorAll) return null;
    var rows = host.querySelectorAll(".row");
    for (var i = 0; i < rows.length; i++) if (rows[i].getAttribute("data-id") === id) return rows[i];
    return null;
  }
  function peekTo(ws) {
    var was = host.getAttribute("data-peek") || "";
    if (was === ws) return;
    if (was) {
      var old = rowOf(was);
      if (old && host.getAttribute("data-peek-open") !== "1") old.classList.remove("open");
    }
    host.setAttribute("data-peek", ws);
    var row = ws ? rowOf(ws) : null;
    host.setAttribute("data-peek-open", row && row.classList.contains("open") ? "1" : "0");
    if (row && row.classList.contains("fd")) row.classList.add("open");
  }

  // The ⋯ menu that is open, if any: shut, and forgotten for the next push.
  function shutMenu() {
    host.setAttribute("data-tk-open", "");
    var open = host.querySelectorAll ? host.querySelectorAll(".row.tkopen") : [];
    for (var j = 0; j < open.length; j++) { open[j].classList.remove("tkopen"); open[j].classList.remove("tkup"); open[j].classList.remove("tkrise"); }
  }

  // A card's own ⋯ (in its header line, not a child card's), or null.
  function tkOf(row) {
    for (var i = 0; i < row.children.length; i++) {
      if (row.children[i].classList.contains("top")) return row.children[i].querySelector(".tk");
    }
    return null;
  }

  // ---- framed by the regatta app ----------------------------------------
  // In a frame, the app asks for the workspace it shows to be marked, and a
  // row click goes to it (above). Top-level, in a plain browser, none of this runs.
  function framed() {
    if (host.__app) return true;
    try {
      return typeof window !== "undefined" && !!window.parent && window.parent !== window &&
        typeof window.parent.postMessage === "function";
    } catch (e) { return false; }
  }
  // The origins allowed to frame the board (the server's frame-ancestors list).
  // Messages go to the app's origin only, never "*": they name workspaces.
  function allowed(o) {
    var p = live().parents;
    return typeof o === "string" && Object.prototype.toString.call(p) === "[object Array]" && p.indexOf(o) >= 0;
  }
  // The parent's origin: what its first message came from, else what the
  // browser says framed this page. Null when neither is an allowed one.
  function appOrigin() {
    var o = host.getAttribute("data-app-origin");
    if (o && allowed(o)) return o;
    try {
      var a = window.location && window.location.ancestorOrigins;
      if (a && a.length && allowed(a[0])) return a[0];
    } catch (e) { /* no location */ }
    return null;
  }
  // To the app, at its origin. Before that is known (no ancestorOrigins, and
  // no "selected" yet), the message waits on #rows (a push does not drop it)
  // and goes when the app's first message names its origin: framed, a click
  // meant for the app never falls through to the server instead.
  // When a snooze preset taken at `now` ends (ms since the epoch, local
  // time).
  function snoozeUntil(key, now) {
    if (key === "1h" || key === "3h") return now.getTime() + (key === "1h" ? 1 : 3) * 3600000;
    var d = new Date(now.getTime());
    // Tomorrow, or the next Monday after today (a week on, on a Monday).
    d.setDate(d.getDate() + (key === "tomorrow" ? 1 : ((8 - d.getDay()) % 7 || 7)));
    d.setHours(9, 0, 0, 0);
    return d.getTime();
  }

  function tell(msg) {
    if (host.__app) return host.__app.tell(msg);
    var o = appOrigin();
    if (o) return window.parent.postMessage(msg, o);
    var q = [];
    try { q = JSON.parse(host.getAttribute("data-app-pending") || "[]"); } catch (e) { q = []; }
    if (Object.prototype.toString.call(q) !== "[object Array]") q = [];
    q.push(msg);
    host.setAttribute("data-app-pending", JSON.stringify(q.slice(-10)));
    // An app that never names its origin: say so, and drop what waited. One
    // timer, restarted by each message queued and cancelled by a flush.
    clearTimeout(pendTimer);
    pendTimer = setTimeout(function () {
      pendTimer = 0;
      if (appOrigin() || !host.getAttribute("data-app-pending")) return;
      clearPending();
      toast("the app didn't answer");
    }, 3000);
  }
  var pendTimer = 0;
  function clearPending() {
    clearTimeout(pendTimer);
    pendTimer = 0;
    if (host.removeAttribute) host.removeAttribute("data-app-pending");
    else host.setAttribute("data-app-pending", "");
  }
  function flush() {
    if (host.__app) return;
    var o = appOrigin(), q = [];
    if (!o) return;
    try { q = JSON.parse(host.getAttribute("data-app-pending") || "[]"); } catch (e) { q = []; }
    clearPending();
    if (Object.prototype.toString.call(q) !== "[object Array]") return;
    for (var i = 0; i < q.length; i++) window.parent.postMessage(q[i], o);
  }
  function mark(ws) {
    host.setAttribute("data-app-sel", ws || "");
    // The news line skips a note about the workspace now open (render.js).
    var nw = R.getElementById ? R.getElementById("news") : null;
    if (nw && typeof nw.__lede === "function") nw.__lede();
    if (!host.querySelectorAll) return;
    var rows = host.querySelectorAll(".row");
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute("data-id") === ws) rows[i].classList.add("appsel");
      else rows[i].classList.remove("appsel");
    }
  }
  // Refreshed on every push; the listener below is installed only once.
  host.setAttribute("data-intent-cfg", JSON.stringify({ port: cfg.port, token: cfg.token,
    parents: Object.prototype.toString.call(cfg.parents) === "[object Array]" ? cfg.parents : [] }));

  // In the app's page: what a frame hears by postMessage comes through
  // cfg.app, kept on #rows so handlers installed by an earlier push reach it.
  if (cfg.app) host.__app = cfg.app;
  function selected(d) {
    flush();
    mark(String(d.ws || ""));
    peekTo(d.peek === true ? String(d.ws || "") : "");
    // What the app does itself instead of the server (its reclaim wizard). An
    // app that never says keeps every chip going to the server.
    if (Object.prototype.toString.call(d.can) === "[object Array]") host.setAttribute("data-app-can", d.can.join(" "));
    // The shelf's sprite, as chosen in the app (its Tray). A board no app
    // has told shows the default, the tuxedo.
    var cat = R.getElementById("cat");
    if (cat && typeof d.sprite === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(d.sprite)) cat.setAttribute("data-sprite", d.sprite);
    shelfPick();
  }
  // Every push redraws the rows: mark the app's workspace again.
  if (framed()) mark(host.getAttribute("data-app-sel") || "");
  if (host.__app && host.getAttribute("data-app-msg") !== V) {
    host.__app.listen(function (d) {
      if (host.getAttribute("data-app-msg") === V && d && d.crew === "selected") selected(d);
    });
    host.setAttribute("data-app-msg", V);
    host.__app.tell({ crew: "ready" });
  } else if (framed() && host.getAttribute("data-app-msg") !== V) {
    window.addEventListener("message", function (ev) {
      if (host.getAttribute("data-app-msg") !== V) return;
      var d = ev.data;
      if (ev.source === window.parent && allowed(ev.origin) && d && d.crew === "selected") {
        host.setAttribute("data-app-origin", ev.origin);
        selected(d);
      }
    });
    host.setAttribute("data-app-msg", V);
    // Listening now: ask the app which workspace it shows. Where the browser
    // does not say who framed it, the ask goes to each allowed origin (it
    // carries nothing; the others drop it).
    var ao = appOrigin(), ps = ao ? [ao] : (live().parents || []);
    for (var pi = 0; pi < ps.length; pi++) {
      try { window.parent.postMessage({ crew: "ready" }, ps[pi]); } catch (e) { /* a bad origin */ }
    }
  }

  // The shelf, framed by an app that says it can pick sprites: a button that
  // asks the app for its Tray. Top-level, in a plain browser, it is only a shelf.
  function canPick() {
    return (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" sprites ") >= 0;
  }
  function shelfPick() {
    var shelf = R.getElementById("shelf");
    if (!shelf || !canPick()) return;
    shelf.setAttribute("data-pick", "1");
    shelf.setAttribute("role", "button");
    shelf.setAttribute("tabindex", "0");
    shelf.setAttribute("aria-label", "Change the shelf's sprite");
    shelf.setAttribute("title", "Change the sprite");
    if (shelf.getAttribute("data-intent") === V) return;
    var ask = function () {
      if (shelf.getAttribute("data-intent") !== V || !canPick()) return;
      tell({ crew: "sprites" });
    };
    shelf.addEventListener("click", ask);
    shelf.addEventListener("keydown", function (ev) {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      ask();
    });
    shelf.setAttribute("data-intent", V);
  }
  // A push redraws nothing in the header, but a newer intent.js re-wires it.
  if (framed()) shelfPick();

  if (host.getAttribute("data-intent") !== V) {
    // The ⋯ menu by keyboard: Enter or Space on the ⋯ or an item acts as a
    // click; Escape shuts an open menu; ⇧F10 or the context-menu key on a
    // focused card opens its ⋯, as a right click does.
    host.addEventListener("keydown", function (ev) {
      if (host.getAttribute("data-intent") !== V) return;
      if (ev.key === "Escape") { if (host.getAttribute("data-tk-open")) { shutMenu(); ev.stopPropagation(); } return; }
      if (ev.key === "ContextMenu" || (ev.key === "F10" && ev.shiftKey)) {
        var crow = ev.target.closest && ev.target.closest(".row");
        var ctk = crow && tkOf(crow);
        if (!ctk) return;
        ev.preventDefault();
        if (!crow.classList.contains("tkopen")) ctk.click();
        var first = crow.querySelector(".tkm .tki");
        if (first && first.focus) first.focus();
        return;
      }
      if (ev.key !== "Enter" && ev.key !== " ") return;
      var k = ev.target.closest && ev.target.closest(".tk, .tki");
      if (!k) return;
      ev.preventDefault();
      k.click();
    });
    // A right click on a card opens its ⋯ menu in place of the system's
    // (mactouch sends a long press on the touch panel as a right click, so
    // this is the panel's long-press menu too). A card without a ⋯ keeps
    // the system's menu.
    host.addEventListener("contextmenu", function (ev) {
      // board_probe's stand-in host hands every event to every listener.
      if (ev.type !== "contextmenu" || host.getAttribute("data-intent") !== V) return;
      var row = ev.target.closest && ev.target.closest(".row");
      var tk = row && tkOf(row);
      if (!tk) return;
      ev.preventDefault();
      if (!row.classList.contains("tkopen")) tk.click();
    });
    // A sideways stroke on a card: the card slides with the fingers, and a
    // stroke that ends past SWIPE px, at least twice as far sideways as up
    // or down, acts: leftward opens the card's ⋯ menu in place, rightward
    // opens its workspace. Anything shorter or steeper springs back and
    // does nothing. The touch panel's one-finger stroke (mactouch) and a
    // trackpad's two-finger one arrive as wheel events, with no end of their
    // own a page can see, so a stroke ends at QUIET ms without one. A
    // pointer dragged sideways on a card (a pen, or mactouch's hold then
    // drag) does the same at Touch, and the click that ends it is
    // swallowed; at the other densities a mouse drag selects text, as ever.
    // In "Next up" an up-or-down drag moves the card among the pins, at any
    // density; the app keeps the order and draws it (board.ts).
    var SWIPE = 64, QUIET = 150, sw = null, pd = null, swallow = false;
    // Touch: the app's density on the board's host (density.ts), or a
    // browser on a touch screen.
    var touchy = function () {
      var r = host.getRootNode ? host.getRootNode() : null;
      var h = r && r.host;
      if ((h && h.getAttribute("data-density")) === "touch") return true;
      try { return !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches); } catch (e) { return false; }
    };
    var still = function () {
      try { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); } catch (e) { return false; }
    };
    var slide = function (row, x) {
      row.classList.toggle("swiping", !!x);
      if (still()) return;
      row.style.transition = x ? "none" : "transform .18s cubic-bezier(.23,1,.32,1)";
      row.style.transform = x ? "translateX(" + Math.max(-96, Math.min(96, x)) + "px)" : "";
    };
    var settle = function (row, x, y) {
      slide(row, 0);
      if (Math.abs(x) < SWIPE || Math.abs(x) < 2 * Math.abs(y)) return;
      if (x < 0) {
        var tk = tkOf(row);
        if (tk && !row.classList.contains("tkopen")) tk.click();
        return;
      }
      var rid = row.getAttribute("data-id");
      if (!rid || row.classList.contains("inert")) return;
      shutMenu();
      if (framed()) { tell({ crew: "select", ws: rid, show: "any" }); mark(rid); }
      else fire({ a: "jump", x: "", el: row }, rid);
    };
    var strokeEnd = function () {
      var s = sw;
      sw = null;
      if (s) settle(s.row, s.x, s.y);
    };
    host.addEventListener("wheel", function (ev) {
      if (ev.type !== "wheel" || host.getAttribute("data-intent") !== V) return;
      var row = ev.target.closest && !ev.target.closest(".tkm") && ev.target.closest(".row");
      if (!row) return;
      if (sw && sw.row !== row) { clearTimeout(sw.timer); strokeEnd(); }
      if (!sw) sw = { row: row, x: 0, y: 0, timer: 0 };
      // The fingers' way is the wheel's opposite (natural scrolling).
      var k = ev.deltaMode === 1 ? 16 : 1;
      sw.x -= ev.deltaX * k;
      sw.y -= ev.deltaY * k;
      if (Math.abs(sw.x) > Math.abs(sw.y)) { ev.preventDefault(); slide(row, sw.x); }
      else slide(row, 0);
      clearTimeout(sw.timer);
      sw.timer = setTimeout(strokeEnd, QUIET);
    }, { passive: false });
    host.addEventListener("pointerdown", function (ev) {
      if (ev.type !== "pointerdown" || host.getAttribute("data-intent") !== V || ev.button !== 0) return;
      var row = ev.target.closest && ev.target.closest(".row");
      if (!row || ev.target.closest(".tk, .tkm, .caret, a, input, textarea, select")) return;
      // Away from Touch a drag only selects text: it is watched so the
      // click it ends with does not jump.
      // One pin drag at a time: a second pointer would lose the first one's
      // drop, and the board waits on it to redraw.
      if (pd && pd.pin && pd.id !== ev.pointerId) return;
      host.removeAttribute("data-pin-drag");
      var strip = row.closest(".next");
      pd = { row: row, x0: ev.clientX, y0: ev.clientY, id: ev.pointerId, on: false, swipes: touchy(), moved: false,
             strip: strip && row.parentNode === strip ? strip : null, pin: false };
    });
    host.addEventListener("pointermove", function (ev) {
      if (ev.type !== "pointermove" || !pd || ev.pointerId !== pd.id) return;
      var dx = ev.clientX - pd.x0, dy = ev.clientY - pd.y0;
      if (pd.pin || (pd.strip && !pd.on && Math.abs(dy) >= 6 && Math.abs(dy) > Math.abs(dx))) {
        if (!pd.pin) {
          // A push since the press drew the card anew: lift the one there now.
          if (!pd.row.isConnected) {
            var id = pd.row.getAttribute("data-id");
            pd.row = [].filter.call(host.querySelectorAll(".next>.row"), function (r) { return r.getAttribute("data-id") === id; })[0];
            if (!pd.row) { pd = null; return; }
            pd.strip = pd.row.parentNode;
          }
          pd.pin = true;
          // No push redraws the rows under the drag (board.ts holds it).
          host.setAttribute("data-pin-drag", "1");
          pd.row.classList.add("lifted");
          try { pd.row.setPointerCapture(ev.pointerId); } catch (e) { /* the pointer is gone */ }
        }
        ev.preventDefault();
        pd.row.style.transform = "translateY(" + dy + "px)";
        return;
      }
      if (!pd.swipes) {
        if (Math.abs(dx) >= 10 || Math.abs(dy) >= 10) pd.moved = true;
        return;
      }
      if (!pd.on) {
        if (Math.abs(dx) < 10 || Math.abs(dx) < 2 * Math.abs(dy)) return;
        pd.on = true;
        try { pd.row.setPointerCapture(ev.pointerId); } catch (e) { /* the pointer is gone */ }
      }
      ev.preventDefault();
      slide(pd.row, dx);
    });
    var pointerEnd = function (ev) {
      if ((ev.type !== "pointerup" && ev.type !== "pointercancel") || !pd || ev.pointerId !== pd.id) return;
      var p = pd;
      pd = null;
      if (p.pin) {
        // Its new place: how many of the other pins its middle is below.
        var others = [].filter.call(p.strip.children, function (r) { return r !== p.row && r.classList.contains("row"); });
        var box = p.row.getBoundingClientRect(), mid = box.top + box.height / 2;
        var to = others.filter(function (r) { var b = r.getBoundingClientRect(); return mid > b.top + b.height / 2; }).length;
        p.row.classList.remove("lifted");
        p.row.style.transform = "";
        host.removeAttribute("data-pin-drag");
        tell({ crew: "pin", ws: p.row.getAttribute("data-id"), act: ev.type === "pointerup" ? "to" : "stay", at: to });
        swallow = true;
        setTimeout(function () { swallow = false; }, 0);
        return;
      }
      if (!p.swipes) {
        // A text selection, not a click on the card.
        if (p.moved && ev.type === "pointerup") {
          swallow = true;
          setTimeout(function () { swallow = false; }, 0);
        }
        return;
      }
      if (!p.on) return;
      if (ev.type === "pointercancel") { slide(p.row, 0); return; }
      settle(p.row, ev.clientX - p.x0, ev.clientY - p.y0);
      // The click this drag ends with is not a click on the card.
      swallow = true;
      setTimeout(function () { swallow = false; }, 0);
    };
    host.addEventListener("pointerup", pointerEnd);
    host.addEventListener("pointercancel", pointerEnd);
    host.addEventListener("click", function (ev) {
      if (ev.type !== "click" || !swallow) return;
      swallow = false;
      ev.preventDefault();
      ev.stopPropagation();
    }, true);
    host.addEventListener("click", function (ev) {
      // A listener from a superseded version stands down instead of acting, so
      // an upgraded page fires exactly one command per click.
      if (host.getAttribute("data-intent") !== V) return;
      // A click anywhere but the ⋯ menu shuts an open one.
      if (!(ev.target.closest && ev.target.closest(".tk, .tkm"))) shutMenu();
      // Dismiss, on an unanswered row or for all of them: the app clears the
      // records these name, by pane and time, and stays where it is.
      var lg = ev.target.closest && ev.target.closest('[data-a="letgo"]');
      if (lg) {
        ev.preventDefault();
        ev.stopPropagation();
        if (framed() && (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" letgo ") >= 0) {
          lg.disabled = true;
          tell({ crew: "letgo", holds: (lg.getAttribute("data-x") || "").split(",").map(function (h) {
            return { pane: h.split("|")[0], at: Number(h.split("|")[1]) };
          }) });
        }
        return;
      }
      // Reclaim, on the merged shelf: the app's window for all of them.
      var rs = ev.target.closest && ev.target.closest('[data-a="reclaims"]');
      if (rs) {
        ev.preventDefault();
        ev.stopPropagation();
        if (framed() && (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" reclaims ") >= 0) tell({ crew: "reclaims" });
        return;
      }
      // The merged shelf's header: open or shut for the next push too.
      var ms = ev.target.closest && ev.target.closest(".mrg summary");
      if (ms) {
        setTimeout(function () { host.setAttribute("data-merged-open", ms.parentNode.open ? "1" : "0"); }, 0);
        return;
      }
      // The unanswered section's header: open or shut for the next push too.
      var us = ev.target.closest && ev.target.closest(".unans summary");
      if (us) {
        setTimeout(function () { host.setAttribute("data-unans-open", us.parentNode.open ? "1" : "0"); }, 0);
        return;
      }
      // The hidden shelf's header (snoozed, settled and tucked rows, all in
      // one): remember it open or shut for the next push.
      var sum = ev.target.closest && ev.target.closest("details.away > summary");
      if (sum) {
        setTimeout(function () { host.setAttribute("data-hidden-open", sum.parentNode.open ? "1" : "0"); }, 0);
        return;
      }
      var t = target(ev.target);
      if (!t) return;
      var row = ev.target.closest(".row");
      var rid = row && row.getAttribute("data-id");
      if (!rid) return;
      // A chip is a specific verb; without this the row's own "select" would
      // fire too and steal focus away from whatever the chip just opened.
      ev.preventDefault();
      ev.stopPropagation();
      if (t.a === "fold") return fold(row, rid);
      // A verb picked from the ⋯ menu shuts it, as a hide does.
      if (t.a !== "tk" && t.el && t.el.closest && t.el.closest(".tkm")) shutMenu();
      // A held command's line: open or fold it. Which one is open lives on
      // the host, so the next push keeps it (render.js heldOf).
      if (t.a === "heldfold") {
        var hk = t.x, was = host.getAttribute("data-held-open") || "";
        host.setAttribute("data-held-open", was === hk ? "" : hk);
        if (t.el.classList) t.el.classList.toggle("open", was !== hk);
        return;
      }
      // A landing's Approve, Skip, Retry or Log: the regatta app answers it
      // (land_watch.rs), for a merge it knows; anywhere else nothing runs.
      if (t.a === "land") {
        var lp = String(t.x).split("|");
        if (framed() && lp.length >= 3 && (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" land ") >= 0) {
          // The worktree the board read the landing from; the app checks it
          // belongs to the merge's repo before it acts.
          tell({ crew: "land", ws: rid, act: lp[0], merge: lp[1], recipe: lp[2], cwd: lp.slice(3).join("|") });
          mark(rid);
        } else {
          toast("a landing is answered from the regatta app");
        }
        return;
      }
      // A held command's Run, Copy or Dismiss: only the regatta app runs
      // one, in that pane, from its own record of the command (ADR 0094).
      // The message names the pane and the record's time, never the text.
      if (t.a === "held") {
        var hp = String(t.x).split("|");
        if (framed() && hp.length === 3 && (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" held ") >= 0) {
          tell({ crew: "held", ws: rid, act: hp[0], pane: hp[1], at: Number(hp[2]) });
          mark(rid);
        } else {
          toast("a held command runs from the regatta app, in its pane");
        }
        return;
      }
      // The ⋯ menu (framed by the app only): open it, or hand the choice to
      // the app, which keeps tucked.json and says what it did, with Undo.
      if (t.a === "tk") {
        var openNow = !row.classList.contains("tkopen");
        shutMenu();
        if (openNow) {
          // Near the bottom (the news bar sits there), it opens upward.
          var r = row.getBoundingClientRect ? row.getBoundingClientRect() : null;
          var up = !!r && typeof window.innerHeight === "number" && r.bottom > window.innerHeight - 140;
          row.classList.add("tkopen");
          if (up) row.classList.add("tkup");
          // It rises from the ⋯ this once (board.html .tkrise); a push that
          // opens it again from data-tk-open draws it in place.
          row.classList.add("tkrise");
          // A push redraws the rows: render.js opens it again from these.
          host.setAttribute("data-tk-open", rid);
          host.setAttribute("data-tk-up", up ? "1" : "0");
        }
        return;
      }
      // The ⋯ menu's Pin to top, Unpin, Move up and Move down.
      if (t.a === "pin") {
        shutMenu();
        if (framed()) tell({ crew: "pin", ws: rid, act: t.x });
        return;
      }
      // The ⋯ menu's Rename item: the app asks for a new sticky name.
      if (t.a === "rename") {
        shutMenu();
        if (framed() && (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" rename ") >= 0) {
          var rnm2 = row.querySelector(".nm");
          tell({ crew: "rename", ws: rid, name: rnm2 ? rnm2.textContent : rid });
        }
        return;
      }
      // The ⋯ menu's colour row: the app gives the worktree that colour
      // (crew-color set), and the next push draws it.
      if (t.a === "color") {
        shutMenu();
        if (framed() && /^[A-Za-z]+$/.test(t.x || "") && (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" color ") >= 0) {
          var cn = row.querySelector(".nm");
          tell({ crew: "color", ws: rid, color: t.x, name: cn ? cn.textContent : rid });
        }
        return;
      }
      if (t.a === "tuck") {
        shutMenu();
        if (framed()) {
          var nm = row.querySelector(".nm");
          var msg = { crew: "tuck", ws: rid, level: t.x, name: nm ? nm.textContent : rid };
          // "snooze:<preset>": the end is taken now, as the app's own menu does.
          if (/^snooze:/.test(t.x)) {
            msg.level = "snooze";
            msg.until = snoozeUntil(t.x.slice(7), new Date());
          }
          tell(msg);
        }
        return;
      }
      // Resume when the limit resets (the menu item) or stop it (the menu item, the armed
      // chip): the app keeps resume.json. Unframed, nothing writes it.
      if (t.a === "resume") {
        shutMenu();
        if (framed()) {
          var rnm = row.querySelector(".nm");
          tell({ crew: "resume", ws: rid, on: t.x === "on", name: rnm ? rnm.textContent : rid });
        }
        return;
      }
      // Framed by the regatta app, the clicks that go to a workspace or its
      // plan (a card's body, its header, Plan, the Wake) show it in the app:
      // its terminal and pages beside the board. The server is not asked to
      // jump. Every other chip goes to the server's /do.
      // Reclaim, framed by an app with a wizard of its own: the app shows what
      // would go and asks there. Anywhere else, the server says to use it.
      if (framed() && t.a === "reclaim" && (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" reclaim ") >= 0) {
        var rn = row.querySelector ? row.querySelector(".nm") : null;
        tell({ crew: "reclaim", ws: rid, name: rn ? rn.textContent : rid });
        return;
      }
      // Diff, framed by an app that makes the review itself (the regatta app
      // on its own tmux): it opens the review beside that workspace's
      // terminal in its Dock. Anywhere else the server runs lookout.
      if (framed() && t.a === "diff" && (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" diff ") >= 0) {
        var dn = row.querySelector ? row.querySelector(".nm") : null;
        tell({ crew: "diff", ws: rid, name: dn ? dn.textContent : rid });
        return;
      }
      // A PR pill, framed by an app whose Wake lists PRs: that workspace's
      // Wake, on the pill's group. Anywhere else the prs action opens the Wake.
      if (framed() && t.a === "prs" && (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" prs ") >= 0) {
        tell({ crew: "prs", ws: rid, group: t.x || "" });
        mark(rid);
        return;
      }
      // A pane row, framed by the app: show that workspace there with the
      // pane's own terminal up, as a card's body shows the workspace.
      if (framed() && t.a === "pane" && t.x) {
        tell({ crew: "select", ws: rid, show: "any", pane: t.x });
        mark(rid);
        return;
      }
      // A row that opens nothing (a sub-agent's shell): the click stops here.
      if (t.a === "none") return;
      // A sub-agent or run row, framed by an app that opens those pages
      // itself: the page in its Sheet, beside that workspace's terminal.
      // Anywhere else the server's agent and run actions open it.
      if (framed() && (t.a === "agent" || t.a === "run" || t.a === "runs") && t.x &&
          (" " + (host.getAttribute("data-app-can") || "") + " ").indexOf(" agents ") >= 0) {
        var path = t.el.getAttribute("data-path") || "";
        if (/^\/(agent|run)\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(path) || /^\/runs\/[A-Za-z0-9_-]+$/.test(path)) {
          var lab = t.a === "runs" ? null : t.el.querySelector(".ak");
          tell({ crew: "page", ws: rid, path: path, title: t.a === "runs" ? "Background work" : lab ? lab.textContent : t.x });
          mark(rid);
        }
        return;
      }
      if (framed() && SHOWN[t.a]) {
        tell({ crew: "select", ws: rid, show: SHOWN[t.a] });
        mark(rid);
        return;
      }
      fire(t, rid);
    });
    host.setAttribute("data-intent", V);
  }

  // The fold-all button: with any card open, fold every open card; with
  // none open, open every top-level card (a family's children keep their
  // own state). Each is remembered as a choice, as a click on its caret is.
  var foldAll = R.getElementById("foldall");
  if (foldAll && foldAll.getAttribute("data-intent") !== V) {
    foldAll.addEventListener("click", function () {
      if (foldAll.getAttribute("data-intent") !== V) return;
      flip(function () {
        var open = host.querySelectorAll(".row.fd.open");
        for (var i = 0; i < open.length; i++) foldNow(open[i], open[i].getAttribute("data-id") || "");
        if (!open.length) {
          var shut = host.querySelectorAll(".row.fd:not(.open):not(.kid)");
          for (var j = 0; j < shut.length; j++) foldNow(shut[j], shut[j].getAttribute("data-id") || "");
        }
      });
      showFoldAll();
    });
    foldAll.setAttribute("data-intent", V);
  }

  // A notification in the footer: show its workspace with its pane, as a
  // card's pane row does. Framed, the app does it; in a plain browser, the
  // pane verb (which needs the workspace to be a row on the board).
  var newsEl = R.getElementById("news");
  if (newsEl && newsEl.getAttribute("data-intent") !== V) {
    newsEl.addEventListener("click", function (ev) {
      if (newsEl.getAttribute("data-intent") !== V) return;
      var it = ev.target.closest && ev.target.closest(".ni");
      if (!it || !it.getAttribute("data-ws")) return;
      var ws = it.getAttribute("data-ws") || "", pane = it.getAttribute("data-pane") || "";
      if (framed()) {
        tell(pane ? { crew: "select", ws: ws, show: "any", pane: pane } : { crew: "select", ws: ws, show: "any" });
        mark(ws);
        return;
      }
      fire(pane ? { a: "pane", x: pane, el: it } : { a: "jump", x: "", el: it }, ws);
    });
    newsEl.setAttribute("data-intent", V);
  }

  // The stamp's click has never changed, and its listener carries no version
  // check (v3's did not, and it cannot be retired from here). So it is
  // installed once per page, whatever version got there first: re-installing
  // it on an upgrade sent every sync click twice.
  var stamp = R.getElementById("stamp");
  if (stamp && !stamp.getAttribute("data-intent")) {
    stamp.title = "Force a full reconcile";
    stamp.addEventListener("click", function () {
      fire({ a: "sync", x: "", el: stamp }, "-");
    });
    stamp.setAttribute("data-intent", V);
  }
  return "wired";
}

// The regatta app imports this file into its own page (app/ui/board.ts), where a
// declaration is the module's alone: it is put where the app finds it.
if (typeof globalThis !== "undefined") globalThis.__boardIntent = __boardIntent;
