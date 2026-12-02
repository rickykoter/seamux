<script>
// A seamux page framed in the app: it says where it is and how far down it
// was, so the app's Back and Forward can bring a place back. Outside a frame
// it does nothing: a browser has its own.
(function () {
  if (window.parent === window) return;
  var H = window.history, quiet = false, before = 0;
  function here() { return location.pathname + location.search + location.hash; }
  function box() { return document.querySelector("[data-nav-scroll]") || document.scrollingElement || document.documentElement; }
  // Only an ancestor the page's frame-ancestors allows can hear this.
  function say(m) { try { window.parent.postMessage(m, "*"); } catch (e) {} }
  var last = here();
  function moved(y) {
    var h = here();
    if (h === last) return;
    last = h;
    if (!quiet) say({ seamux: "at", path: h, load: false, y: y });
  }
  ["replaceState", "pushState"].forEach(function (k) {
    var was = H[k];
    H[k] = function () {
      var y = box().scrollTop, r = was.apply(H, arguments);
      moved(y);
      return r;
    };
  });
  // A plain #link scrolls before hashchange says so: keep where it was.
  function note() { before = box().scrollTop; }
  addEventListener("click", note, true);
  addEventListener("keydown", note, true);
  addEventListener("hashchange", function () { moved(before); });
  addEventListener("message", function (e) {
    var d = e.data;
    if (e.source !== window.parent || !d || d.seamux !== "go" || typeof d.hash !== "string") return;
    if (d.hash && d.hash[0] !== "#") return;
    quiet = true;
    try {
      H.replaceState(null, "", location.pathname + location.search + d.hash);
      // The page draws the place itself (lookout's file); else it scrolls.
      dispatchEvent(new Event("hashchange"));
      var t = d.hash.length > 1 && document.getElementById(decodeURIComponent(d.hash.slice(1)));
      if (typeof d.y === "number") box().scrollTop = d.y;
      else if (t) t.scrollIntoView({ block: "start" });
      else if (!d.hash) box().scrollTop = 0;
    } catch (err) {}
    last = here();
    quiet = false;
  });
  // A mouse's side buttons.
  addEventListener("mouseup", function (e) {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    say({ seamux: "travel", by: e.button === 3 ? -1 : 1 });
  }, true);
  // How far down it is, once a scroll settles: the app unloads a page left
  // unseen for a while and brings it back here.
  var settle = 0;
  addEventListener("scroll", function () {
    clearTimeout(settle);
    settle = setTimeout(function () { say({ seamux: "y", y: box().scrollTop }); }, 400);
  }, true);
  say({ seamux: "at", path: last, load: true, y: 0 });
})();
</script>
