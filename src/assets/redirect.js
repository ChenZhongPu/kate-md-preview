(function () {
  const meta = document.querySelector('meta[name="kmp-target"]');
  const target = meta ? meta.getAttribute("content") || "" : "";
  if (target.startsWith("/s/") && !target.startsWith("//")) {
    window.location.replace(target);
  }
})();
