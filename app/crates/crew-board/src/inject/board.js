
<style>html[data-feed="lost"] #stamp::after{content:" · reconnecting"}</style>
<script>
(function(){
  var T = "__TOKEN__", PORT = __PORT__, PARENTS = __PARENTS__;
  // EventSource reconnects by itself; the stamp says so while it is down.
  var es = null;
  function listen(){
    es = new EventSource("/board/events?t=" + encodeURIComponent(T));
    es.addEventListener("state", function(ev){
      var d;
      try { d = JSON.parse(ev.data); } catch (e) { return; }
      document.documentElement.removeAttribute("data-feed");
      __boardRender(d);
      __boardIntent({ port: PORT, token: T, parents: PARENTS });
    });
    es.onerror = lost;
  }
  // A server that restarted has a new token and refuses this one, and a
  // refused EventSource never retries: if the stream stays down while the
  // server answers, this page is stale, so it loads afresh.
  var stale = 0;
  function lost(){
    document.documentElement.setAttribute("data-feed", "lost");
    clearTimeout(stale);
    stale = setTimeout(function(){
      if (!es || es.readyState === 1) return;
      fetch("/health", { cache: "no-store" })
        .then(function(r){ if (r.ok) location.reload(); })
        .catch(function(){});
    }, 4000);
  }
  listen();
  // Nobody can see the page: let the stream go, so the server stops building
  // for it. Opening it again sends the newest state at once and builds afresh.
  function seen(on){
    if (on) { if (!es) listen(); return; }
    clearTimeout(stale);
    if (es) es.close();
    es = null;
  }
  document.addEventListener("visibilitychange", function(){ seen(!document.hidden); });
  // Framed by the app, a hidden window's page hears no visibilitychange: the
  // app says so itself.
  window.addEventListener("message", function(ev){
    if (ev.source !== window.parent || ev.source === window || PARENTS.indexOf(ev.origin) < 0) return;
    if (ev.data && ev.data.crew === "seen") seen(!!ev.data.on);
  });
})();
</script>
