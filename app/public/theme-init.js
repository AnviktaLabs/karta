(function applyInitialColorScheme() {
  try {
    var stored = window.localStorage.getItem("karta-color-scheme");
    var scheme = stored === "light" || stored === "dark" ? stored : "light dark";
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute("content", scheme);
    }
  } catch (_) {
    // Storage may be blocked; fall back to system color-scheme.
  }
})();
