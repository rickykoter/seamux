<script>
// A browser check's run, watched: serve.mjs serves check.html at
// /plan/<slug>/check/<n>/<id> with this script. It reads the run's evidence
// through /check/evidence (the plan's token), shows the newest frame while the
// run goes, and steps back through every frame after. ← → step a frame,
// Home/End jump, a step in the rail jumps to its first frame (a failed one to
// its key frame), and stepping back stops following until "back to live".
(function(){
  var T = "__TOKEN__", SLUG = "__SLUG__", N = "__N__", ID = "__ID__";
  var $ = function(id){ return document.getElementById(id); };
  var img = $("frame"), empty = $("empty"), slider = $("slider"), count = $("count"), live = $("live");
  var said = $("said"), saidTxt = $("saidtxt"), steps = $("steps"), sub = $("sub");
  var ev = null, idx = -1, follow = true, seen = "";

  function q(path){ return path + "?t=" + encodeURIComponent(T) + "&slug=" + encodeURIComponent(SLUG) + "&n=" + encodeURIComponent(N) + "&id=" + encodeURIComponent(ID); }
  function frameUrl(f){ return "/plan-evidence/" + encodeURIComponent(SLUG) + "/" + encodeURIComponent(ev.dir) + "/" + encodeURIComponent(f); }
  function frames(){ return (ev && ev.framesList) || []; }
  function running(){ return !!ev && ev.status === "running"; }

  // The step a frame index belongs to (steps carry from/to frame indexes).
  function stepAt(k){
    var s = ((ev && ev.steps) || []).filter(function(x){ return x.from <= k && (x.to === null || k < x.to || (x.to === x.from && k === x.from)); });
    return s.length ? s[s.length - 1] : null;
  }
  // A failed step's key frame (key-NN.png has no index), else its last frame.
  function failIndex(){
    var s = ((ev && ev.steps) || []).filter(function(x){ return x.status === "fail"; })[0];
    return s ? Math.max(0, Math.min(frames().length - 1, (s.to !== null ? s.to : frames().length) - 1)) : -1;
  }

  // Swap the frame in only once it has loaded: no blank between frames.
  var want = "";
  function showFrame(){
    var f = frames()[idx];
    if (!f) { img.hidden = true; empty.hidden = false; return; }
    var url = frameUrl(f);
    if (url === want) return;
    want = url;
    var pre = new Image();
    // A frame that will not load still shows (its alt text says which), so
    // the stage never sits on "waiting" for a run that has frames.
    pre.onload = pre.onerror = function(){ if (want !== url) return; img.src = url; img.hidden = false; empty.hidden = true; };
    pre.src = url;
    var s = stepAt(idx);
    img.alt = "frame " + (idx + 1) + (s ? ", step " + s.label : "");
    img.className = idx === failIndex() && ev.result === "fail" ? "fail" : "";
  }

  function drawRail(){
    var html = "", cur = stepAt(idx);
    ((ev && ev.steps) || []).forEach(function(s, k){
      var mark = s.status === "pass"
        ? '<svg class="mark" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="6" fill="var(--ok)"/><path d="M3.4 6.2 5.2 8l3.4-3.6" fill="none" stroke="var(--bg)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        : s.status === "fail"
        ? '<svg class="mark" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="6" fill="var(--bad)"/><path d="M4 4l4 4M8 4 4 8" stroke="var(--bg)" stroke-width="1.5" stroke-linecap="round"/></svg>'
        : '<span class="mark run" aria-hidden="true"></span>';
      var on = cur && cur === s ? " on" : "";
      var word = s.status === "pass" ? "passed" : s.status === "fail" ? "failed" : "running";
      html += '<li class="' + s.status + on + '"><button type="button" data-k="' + k + '" title="' + esc(s.label) + " · " + word + '">' + mark +
        '<span class="lbl">' + esc(s.label) + '</span><span class="at">' + (s.from + 1) + "</span></button></li>";
    });
    steps.innerHTML = html;
  }
  function esc(s){ return String(s == null ? "" : s).replace(/[&<>"']/g, function(c){ return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }

  function drawSaid(){
    var n = frames().length, s = stepAt(idx), cls = "", txt;
    if (!ev || (!n && !running())) txt = ev && ev.status === "pending" ? "not run yet: run it from the plan page" : "no run yet";
    else if (running() && follow) { cls = "live"; txt = "live · " + (ev.label ? "step: " + ev.label : "starting"); }
    else if (running()) { cls = "live"; txt = "stepping back · frame " + (idx + 1) + " of " + n + (s ? " · " + s.label : ""); }
    else if (ev.result === "fail") { cls = "fail"; txt = "failed in “" + (ev.label || "?") + "”" + (ev.error ? ": " + ev.error.split("\n")[0] : ""); }
    else if (ev.result === "pass") { cls = "pass"; txt = "passed · " + n + " frames" + (s ? " · " + s.label : ""); }
    else txt = n + " frames" + (s ? " · " + s.label : "");
    said.className = cls; saidTxt.textContent = txt; saidTxt.title = txt;
    live.hidden = !(running() && !follow);
  }

  function draw(){
    var n = frames().length;
    if (follow) idx = running() || ev.result !== "fail" ? n - 1 : failIndex();
    if (idx >= n) idx = n - 1;
    slider.max = String(Math.max(0, n - 1)); slider.value = String(Math.max(0, idx)); slider.disabled = n < 2;
    count.textContent = (n ? idx + 1 : 0) + "/" + n;
    $("prev").disabled = idx <= 0; $("next").disabled = idx >= n - 1;
    showFrame(); drawRail(); drawSaid();
  }

  function go(k){
    var n = frames().length;
    if (!n) return;
    idx = Math.max(0, Math.min(n - 1, k));
    // At the newest frame of a live run, following resumes on its own.
    follow = running() && idx === n - 1;
    draw();
  }

  slider.addEventListener("input", function(){ go(+slider.value); });
  $("prev").addEventListener("click", function(){ go(idx - 1); });
  $("next").addEventListener("click", function(){ go(idx + 1); });
  live.addEventListener("click", function(){ follow = true; draw(); });
  steps.addEventListener("click", function(e){
    var b = e.target.closest("button[data-k]");
    if (!b) return;
    var s = ev.steps[+b.getAttribute("data-k")];
    go(s.status === "fail" ? failIndex() : s.from);
  });
  document.addEventListener("keydown", function(e){
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target === slider && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return; // the slider steps itself
    if (e.key === "ArrowLeft") { e.preventDefault(); go(idx - 1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); go(idx + 1); }
    else if (e.key === "Home") { e.preventDefault(); go(0); }
    else if (e.key === "End") { e.preventDefault(); if (running()) { follow = true; draw(); } else go(frames().length - 1); }
  });

  function poll(){
    fetch(q("/check/evidence")).then(function(r){ return r.json(); }).then(function(j){
      if (j && j.ok === false && /no plan |no increment |has no check /.test(j.detail || "")) {
        // The engine refused: no such plan, increment or check. Say so and
        // stop; asking again gets the same answer. Other refusals (a slow
        // engine) poll again below.
        said.className = "fail"; saidTxt.textContent = j.detail || "deep-plan has no such check"; saidTxt.title = saidTxt.textContent;
        sub.textContent = "no such check";
        return;
      }
      if (j && j.ok !== false) {
        var key = JSON.stringify(j);
        if (key !== seen) {
          seen = key; ev = j;
          sub.textContent = (j.status || "") + (j.frames ? " · " + j.frames + " frames" : "");
          draw();
        }
      }
      setTimeout(poll, running() ? 1000 : 5000);
    }).catch(function(){
      saidTxt.textContent = "the deep-plan server did not answer; trying again";
      setTimeout(poll, 5000);
    });
  }
  poll();
})();
// Daylight: the regatta app that frames this page says when its cream light is on (appearance.ts).
typeof addEventListener==="function"&&addEventListener("message",function(e){if(e.source!==parent||!e.data||typeof e.data.regattaDaylight!=="boolean")return;var d=document.documentElement;if(e.data.regattaDaylight)d.setAttribute("data-daylight","");else d.removeAttribute("data-daylight")});
</script>
