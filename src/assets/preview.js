(function () {
  const root = document.documentElement;
  const body = document.body;
  const fragmentUrl = body.dataset.fragmentUrl || "";
  const eventsUrl = body.dataset.eventsUrl || "";
  const sessionId = body.dataset.sessionId || "";
  const csrfMeta = document.querySelector('meta[name="kmp-csrf"]');
  const csrfToken = csrfMeta ? csrfMeta.getAttribute("content") || "" : "";

  const securityLevel = body.dataset.securityLevel;
  let shownHash = body.dataset.contentHash;
  let remoteImages = Number(body.dataset.remoteImages || "0") || 0;
  let blockedRemoteImages = Number(body.dataset.blockedRemoteImages || "0") || 0;
  const offlineForced = body.dataset.offlineForced === "true";

  // --- Theme switcher (scoped to topbar shell) ---
  const topbar = document.querySelector("header.topbar");
  const themeSwitch = topbar ? topbar.querySelector("#theme-switch") : null;
  const themeOpts = themeSwitch ? Array.from(themeSwitch.querySelectorAll(".theme-opt")) : [];
  const ghLight = document.getElementById("gh-css-light");
  const ghDark = document.getElementById("gh-css-dark");
  const hljsLight = document.getElementById("hljs-css-light");
  const hljsDark = document.getElementById("hljs-css-dark");
  const modes = ["auto", "light", "dark"];

  function applyTheme(mode) {
    if (!modes.includes(mode)) mode = "auto";
    root.setAttribute("data-theme", mode);
    try {
      localStorage.setItem("kate-md-theme", mode);
    } catch {
      // ignore storage failure
    }
    for (const opt of themeOpts) {
      opt.setAttribute("aria-checked", String(opt.dataset.themeOpt === mode));
    }
    if (mode === "light") {
      ghLight.media = "all";
      hljsLight.media = "all";
      ghDark.media = "not all";
      hljsDark.media = "not all";
    } else if (mode === "dark") {
      ghLight.media = "not all";
      hljsLight.media = "not all";
      ghDark.media = "all";
      hljsDark.media = "all";
    } else {
      ghLight.media = "(prefers-color-scheme: light)";
      hljsLight.media = "(prefers-color-scheme: light)";
      ghDark.media = "(prefers-color-scheme: dark)";
      hljsDark.media = "(prefers-color-scheme: dark)";
    }
  }

  let savedTheme = "auto";
  try {
    savedTheme = localStorage.getItem("kate-md-theme") || "auto";
  } catch {
    // ignore
  }
  applyTheme(savedTheme);
  for (const opt of themeOpts) {
    opt.addEventListener("click", () => applyTheme(opt.dataset.themeOpt));
  }

  // --- Server port / PID toggle ---
  const metaToggle = topbar ? topbar.querySelector("#meta-toggle") : null;
  const metaPill = topbar ? topbar.querySelector("#server-meta-pill") : null;
  if (metaToggle && metaPill) {
    metaToggle.addEventListener("click", () => {
      const expanded = metaToggle.getAttribute("aria-expanded") === "true";
      const next = !expanded;
      metaToggle.setAttribute("aria-expanded", String(next));
      metaToggle.title = next ? "Hide server port and PID" : "Show server port and PID";
      metaPill.hidden = !next;
    });
  }

  // --- Preview security settings ---
  const trustBtn = topbar ? topbar.querySelector("#trust-btn") : null;
  const trustMenu = topbar ? topbar.querySelector("#trust-menu") : null;

  function setTrustMenuOpen(open) {
    trustMenu.hidden = !open;
    trustBtn.setAttribute("aria-expanded", String(open));
  }

  function syncTrustButton() {
    if (!trustBtn || !trustMenu) return;
    trustBtn.hidden = remoteImages === 0 && blockedRemoteImages === 0;
    trustBtn.disabled = offlineForced;
    trustBtn.dataset.state = offlineForced ? "offline" : blockedRemoteImages > 0 ? "blocked" : "trusted";
    trustBtn.title = offlineForced
      ? "Offline mode (--offline) blocks remote and local HTTP images"
      : blockedRemoteImages > 0
        ? `${blockedRemoteImages} image(s) blocked · Preview security settings`
        : "Preview security settings";
    if (trustBtn.hidden || offlineForced) setTrustMenuOpen(false);
  }

  if (trustBtn && trustMenu && !offlineForced) {
    const options = [...trustMenu.querySelectorAll("button[data-security-level]")];
    const error = trustMenu.querySelector(".trust-error");
    let saving = false;

    trustBtn.addEventListener("click", () => {
      const opening = trustMenu.hidden;
      setTrustMenuOpen(opening);
      if (opening) options.find((option) => option.dataset.securityLevel === securityLevel)?.focus();
    });
    document.addEventListener("click", (ev) => {
      if (!trustMenu.hidden && !trustMenu.contains(ev.target) && !trustBtn.contains(ev.target)) {
        setTrustMenuOpen(false);
      }
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && !trustMenu.hidden) {
        ev.preventDefault();
        setTrustMenuOpen(false);
        trustBtn.focus();
      }
    });
    for (const option of options) {
      option.addEventListener("click", async () => {
        const level = option.dataset.securityLevel;
        if (saving || !sessionId) return;
        if (level === securityLevel) {
          setTrustMenuOpen(false);
          trustBtn.focus();
          return;
        }
        saving = true;
        trustMenu.setAttribute("aria-busy", "true");
        if (error) error.hidden = true;
        try {
          const resp = await fetch("/api/trust", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Preview-Csrf": csrfToken,
            },
            body: JSON.stringify({ session: sessionId, level }),
          });
          if (resp.ok) {
            window.location.reload();
            return;
          }
        } catch {
          // Show the same save failure as a rejected response.
        }
        saving = false;
        trustMenu.setAttribute("aria-busy", "false");
        if (error) error.hidden = false;
      });
    }
  }
  syncTrustButton();

  // --- Width & Zoom controls (scoped to topbar shell) ---
  const dot = topbar ? topbar.querySelector("#status-dot") : null;
  const pageLayout = document.getElementById("page-layout");
  const article = pageLayout ? pageLayout.querySelector("main.container > #markdown-body") : null;
  const zoomOutBtn = topbar ? topbar.querySelector("#zoom-out") : null;
  const zoomInBtn = topbar ? topbar.querySelector("#zoom-in") : null;
  const zoomResetBtn = topbar ? topbar.querySelector("#zoom-reset") : null;
  const widthToggle = topbar ? topbar.querySelector("#width-toggle") : null;

  function applyWidth(mode) {
    const isWide = mode === "wide";
    if (isWide) {
      root.setAttribute("data-width", "wide");
    } else {
      root.removeAttribute("data-width");
    }
    try {
      localStorage.setItem("kate-md-width", isWide ? "wide" : "standard");
    } catch {
      // ignore
    }
    if (widthToggle) {
      widthToggle.setAttribute("aria-pressed", String(isWide));
      widthToggle.title = isWide ? "Standard width" : "Full width";
    }
    updateActiveHeading();
  }

  if (widthToggle) {
    widthToggle.addEventListener("click", () => {
      const isWide = root.getAttribute("data-width") === "wide";
      applyWidth(isWide ? "standard" : "wide");
    });
  }

  const ZOOM_MIN = 70;
  const ZOOM_MAX = 200;
  const ZOOM_STEP = 10;
  let zoomPercent = 100;

  function applyZoom(nextPercent) {
    const clamped = Math.max(
      ZOOM_MIN,
      Math.min(ZOOM_MAX, Math.round(nextPercent / ZOOM_STEP) * ZOOM_STEP)
    );
    zoomPercent = clamped;
    article.style.zoom = clamped === 100 ? "" : String(clamped / 100);
    try {
      localStorage.setItem("kate-md-zoom", String(clamped));
    } catch {
      // ignore
    }
    if (zoomResetBtn) {
      zoomResetBtn.textContent = clamped + "%";
      zoomResetBtn.classList.toggle("is-zoomed", clamped !== 100);
    }
    if (zoomOutBtn) zoomOutBtn.disabled = clamped <= ZOOM_MIN;
    if (zoomInBtn) zoomInBtn.disabled = clamped >= ZOOM_MAX;
    updateActiveHeading();
  }

  if (zoomOutBtn) zoomOutBtn.addEventListener("click", () => applyZoom(zoomPercent - ZOOM_STEP));
  if (zoomInBtn) zoomInBtn.addEventListener("click", () => applyZoom(zoomPercent + ZOOM_STEP));
  if (zoomResetBtn) zoomResetBtn.addEventListener("click", () => applyZoom(100));

  document.addEventListener("keydown", (ev) => {
    if (ev.ctrlKey || ev.metaKey) {
      if (ev.key === "=" || ev.key === "+") {
        ev.preventDefault();
        applyZoom(zoomPercent + ZOOM_STEP);
        return;
      }
      if (ev.key === "-") {
        ev.preventDefault();
        applyZoom(zoomPercent - ZOOM_STEP);
        return;
      }
      if (ev.key === "0") {
        ev.preventDefault();
        applyZoom(100);
        return;
      }
    }
  });

  window.addEventListener(
    "wheel",
    (ev) => {
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        applyZoom(zoomPercent + (ev.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
      }
    },
    { passive: false }
  );

  // --- Notion-style document outline (scoped to page-layout shell, immune to Markdown DOM IDs) ---
  const outlineToggle = pageLayout ? pageLayout.querySelector(":scope > #outline-toggle") : null;
  const outlinePanel = pageLayout ? pageLayout.querySelector(":scope > #outline-panel") : null;
  const outlineClose = outlinePanel ? outlinePanel.querySelector("#outline-close") : null;
  const outlineNav = outlinePanel ? outlinePanel.querySelector("#outline-nav") : null;
  const outlineCount = outlinePanel ? outlinePanel.querySelector("#outline-count") : null;

  const MAX_RAIL_BARS = 22;
  let headingEntries = [];
  let railBars = [];
  let scrollRaf = 0;

  function syncRailVisibility() {
    if (!outlineToggle || !outlinePanel) return;
    const isOpen = !outlinePanel.hidden;
    outlineToggle.hidden = isOpen || headingEntries.length === 0;
  }

  function setOutlineOpen(open) {
    if (!outlineToggle || !outlinePanel || !pageLayout) return;
    outlineToggle.setAttribute("aria-expanded", String(open));
    outlinePanel.hidden = !open;
    pageLayout.classList.toggle("outline-open", open);
    syncRailVisibility();
    updateActiveHeading();
  }

  function rebuildOutline() {
    if (!outlineNav || !outlineCount || !outlineToggle) return;
    const headings = Array.from(
      article.querySelectorAll("h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]")
    );
    outlineCount.textContent = String(headings.length);
    outlineNav.innerHTML = "";
    outlineToggle.innerHTML = "";
    headingEntries = [];
    railBars = [];

    if (headings.length === 0) {
      const empty = document.createElement("div");
      empty.className = "outline-empty";
      empty.textContent = "No headings";
      outlineNav.appendChild(empty);
      syncRailVisibility();
      return;
    }

    const levels = headings.map((h) => Number(h.tagName.slice(1)));
    const minLevel = Math.min(...levels);

    headings.forEach((heading, idx) => {
      const depth = Math.min(levels[idx] - minLevel, 4);
      const text = (heading.textContent || "").trim();
      const link = document.createElement("a");
      link.className = "outline-link";
      link.href = "#" + encodeURIComponent(heading.id);
      link.textContent = text;
      link.title = text;
      link.style.setProperty("--depth", String(depth));
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        heading.scrollIntoView({ behavior: "smooth", block: "start" });
        history.replaceState(null, "", "#" + encodeURIComponent(heading.id));
        setActiveEntry(idx);
      });
      outlineNav.appendChild(link);
      headingEntries.push({ heading, link, depth });
    });

    const barCount = Math.min(headingEntries.length, MAX_RAIL_BARS);
    for (let b = 0; b < barCount; b++) {
      const srcIdx =
        barCount === headingEntries.length
          ? b
          : Math.round((b * (headingEntries.length - 1)) / Math.max(barCount - 1, 1));
      const barDepth = Math.min(headingEntries[srcIdx].depth, 2);
      const bar = document.createElement("span");
      bar.className = "outline-bar d" + barDepth;
      outlineToggle.appendChild(bar);
      railBars.push(bar);
    }

    syncRailVisibility();
    updateActiveHeading();
  }

  function setActiveEntry(activeIdx) {
    headingEntries.forEach((entry, i) => {
      entry.link.classList.toggle("active", i === activeIdx);
    });
    if (railBars.length > 0 && headingEntries.length > 0) {
      const activeBarIdx =
        railBars.length === headingEntries.length
          ? activeIdx
          : Math.round((activeIdx * (railBars.length - 1)) / Math.max(headingEntries.length - 1, 1));
      railBars.forEach((bar, i) => {
        bar.classList.toggle("active", i === activeBarIdx);
      });
    }
    const active = headingEntries[activeIdx];
    if (active && outlinePanel && !outlinePanel.hidden) {
      const pRect = outlinePanel.getBoundingClientRect();
      const lRect = active.link.getBoundingClientRect();
      if (lRect.top < pRect.top + 32 || lRect.bottom > pRect.bottom - 12) {
        active.link.scrollIntoView({ block: "nearest" });
      }
    }
  }

  function updateActiveHeading() {
    if (headingEntries.length === 0) return;
    const nearBottom =
      window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 8;
    let activeIdx = 0;
    if (nearBottom) {
      activeIdx = headingEntries.length - 1;
    } else {
      for (let i = 0; i < headingEntries.length; i++) {
        if (headingEntries[i].heading.getBoundingClientRect().top <= 76) {
          activeIdx = i;
        } else {
          break;
        }
      }
    }
    setActiveEntry(activeIdx);
  }

  if (outlineToggle) {
    outlineToggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      setOutlineOpen(true);
    });
  }

  if (outlineClose) {
    outlineClose.addEventListener("click", () => setOutlineOpen(false));
  }

  document.addEventListener("click", (ev) => {
    if (
      window.innerWidth < 1280 &&
      outlinePanel &&
      !outlinePanel.hidden &&
      !outlinePanel.contains(ev.target) &&
      (!outlineToggle || !outlineToggle.contains(ev.target))
    ) {
      setOutlineOpen(false);
    }
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !ev.defaultPrevented && outlinePanel && !outlinePanel.hidden) {
      setOutlineOpen(false);
    }
  });

  window.addEventListener(
    "scroll",
    () => {
      if (scrollRaf || headingEntries.length === 0) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        updateActiveHeading();
      });
    },
    { passive: true }
  );

  rebuildOutline();

  let savedWidth = "standard";
  let savedZoom = 100;
  try {
    savedWidth = localStorage.getItem("kate-md-width") || "standard";
    savedZoom = Number(localStorage.getItem("kate-md-zoom"));
  } catch {
    // ignore
  }
  applyWidth(savedWidth);
  applyZoom(
    Number.isFinite(savedZoom) && savedZoom >= ZOOM_MIN && savedZoom <= ZOOM_MAX ? savedZoom : 100
  );

  try {
    const positionKey = "kmp-detached-position";
    const storedPosition = window.sessionStorage.getItem(positionKey);
    if (storedPosition) {
      window.sessionStorage.removeItem(positionKey);
      const position = JSON.parse(storedPosition);
      if (position?.path === window.location.pathname && Number.isFinite(position.x) && Number.isFinite(position.y)) {
        window.addEventListener("load", () => {
          requestAnimationFrame(() => window.scrollTo({ left: position.x, top: position.y, behavior: "instant" }));
        }, { once: true });
      }
    }
  } catch { /* the preview works without a saved position */ }

  // --- Live reload via SSE ---
  if (eventsUrl && fragmentUrl) {
    const es = new EventSource(eventsUrl);
    let expired = false;
    let refreshing = false;
    let refreshQueued = false;
    let retryTimer;

    es.addEventListener("open", () => {
      dot.classList.remove("disconnected");
      dot.title = "Live reload connected";
    });

    es.addEventListener("error", () => {
      if (expired) return;
      dot.classList.add("disconnected");
      dot.title = "Reconnecting...";
    });

    es.addEventListener("session-expired", () => {
      expired = true;
      clearTimeout(retryTimer);
      es.close();
      dot.classList.add("disconnected");
      dot.title = "Preview expired";
      document.getElementById("kmp-session-expired").hidden = false;
      if (trustBtn && trustMenu) {
        setTrustMenuOpen(false);
        trustBtn.disabled = true;
      }
    });

    async function refreshPreview() {
      if (expired) return;
      clearTimeout(retryTimer);
      if (refreshing) {
        refreshQueued = true;
        return;
      }
      refreshing = true;
      try {
        const resp = await fetch(fragmentUrl, { cache: "no-store" });
        if (!resp.ok) throw new Error("Preview fragment is unavailable");
        const data = await resp.json();
        if (expired) return;
        if (data.securityLevel !== securityLevel) {
          window.location.reload();
          return;
        }
        if (data.hash === shownHash) return;
        const scrollY = window.scrollY;
        const openDetails = Array.from(article.querySelectorAll("details")).map((d) => d.open);
        shownHash = data.hash;
        article.innerHTML = data.html;
        if (data.title) document.title = data.title + " — Markdown Preview";
        if (typeof data.remoteImages === "number") {
          remoteImages = data.remoteImages;
        }
        if (typeof data.blockedRemoteImages === "number") {
          blockedRemoteImages = data.blockedRemoteImages;
        }
        syncTrustButton();
        Array.from(article.querySelectorAll("details")).forEach((d, i) => {
          if (openDetails[i]) d.open = true;
        });
        rebuildOutline();
        window.scrollTo({ top: scrollY, behavior: "instant" });
      } catch {
        if (!expired) retryTimer = setTimeout(refreshPreview, 1000);
      } finally {
        refreshing = false;
        if (refreshQueued) {
          refreshQueued = false;
          refreshPreview();
        }
      }
    }

    es.addEventListener("ready", (event) => {
      const { hash, securityLevel: currentLevel } = JSON.parse(event.data);
      if (hash !== shownHash || currentLevel !== securityLevel) return refreshPreview();
    });
    es.addEventListener("update", refreshPreview);
  }
})();
