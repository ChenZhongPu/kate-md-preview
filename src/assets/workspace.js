(() => {
  const workspace = document.querySelector('meta[name="kmp-workspace"]').content;
  const csrf = document.querySelector('meta[name="kmp-csrf"]').content;
  const tabBar = document.getElementById("tabs");
  const viewer = document.getElementById("viewer");
  const status = document.getElementById("status");
  const query = new URLSearchParams({ workspace });
  const positionKey = `kmp-positions-${workspace}`;
  let positions = new Map();
  try { positions = new Map(JSON.parse(sessionStorage.getItem(positionKey) || "[]")); } catch { /* use in-memory positions */ }
  let tabs = [];
  let active = null;
  let frame = null;
  let shownHash;

  function setStatus(message) {
    status.textContent = message;
    status.hidden = !message;
  }

  async function updateTabs(action, target, hash) {
    const response = await fetch(`/api/workspace/tabs?${query}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Preview-Csrf": csrf },
      body: JSON.stringify({ action, target, hash }),
    });
    if (!response.ok) throw new Error(`Could not ${action} the tab.`);
  }

  function send(action, target, hash) {
    updateTabs(action, target, hash).catch((error) => setStatus(error.message));
  }

  function rememberPosition() {
    try {
      const content = frame?.contentWindow;
      if (active && content?.location.pathname === active) {
        positions.set(active, {
          x: content.scrollX, y: content.scrollY, hash: content.location.hash, targetHash: shownHash,
        });
      }
      sessionStorage.setItem(positionKey, JSON.stringify([...positions]));
    } catch { /* a loading or restricted frame may not expose its position */ }
  }

  function tabView(tab) {
    const saved = positions.get(tab.path);
    const position = saved?.targetHash === tab.hash ? saved : null;
    const url = new URL(tab.path, window.location.origin);
    url.hash = position?.hash ?? tab.hash ?? "";
    return { url, position };
  }

  function detachTab(tab) {
    rememberPosition();
    const { url, position } = tabView(tab);
    const popup = window.open("about:blank", "_blank", "popup");
    if (!popup || popup.closed) {
      setStatus("The browser blocked the new window. Allow pop-ups to move this tab.");
      return;
    }

    try {
      popup.opener = null;
      if (position) {
        try {
          popup.sessionStorage.setItem("kmp-detached-position", JSON.stringify({
            path: url.pathname, x: position.x, y: position.y,
          }));
        } catch { /* the preview can still open if storage is unavailable */ }
      }
      popup.location.replace(url.href);
    } catch {
      popup.close();
      setStatus("Could not open the preview window.");
      return;
    }
    send("close", tab.path);
  }

  function cycleTab(event) {
    if (!event.ctrlKey || event.altKey || event.shiftKey || !tabs.length) return;
    const direction = event.key === "PageDown" ? 1 : event.key === "PageUp" ? -1 : 0;
    if (!direction) return;
    const index = tabs.findIndex((tab) => tab.path === active);
    event.preventDefault();
    send("select", tabs[(index + direction + tabs.length) % tabs.length].path);
  }

  function renderViewer(tab) {
    if (tab?.path === active && frame) {
      if (tab.hash && tab.hash !== shownHash) frame.contentWindow.location.hash = tab.hash;
      shownHash = tab.hash;
      return;
    }
    rememberPosition();
    frame?.remove();
    frame = null;
    active = tab?.path || null;
    shownHash = tab?.hash;
    if (!tab) return;

    const { url, position } = tabView(tab);
    url.searchParams.set("workspace", workspace);
    const nextFrame = document.createElement("iframe");
    nextFrame.title = tab.name;
    nextFrame.src = url.href;
    nextFrame.addEventListener("load", () => {
      if (frame !== nextFrame || !nextFrame.contentDocument) return;
      const content = nextFrame.contentWindow;
      if (position) {
        content.requestAnimationFrame(() => content.scrollTo(position.x, position.y));
      }
      content.addEventListener("keydown", cycleTab);
      content.document.addEventListener("click", (event) => {
        if (event.defaultPrevented || event.button !== 0 ||
            event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
        const link = event.target.closest("a[href]");
        if (!link || link.target || link.hasAttribute("download")) return;
        const target = new URL(link.href);
        if (target.origin !== url.origin || target.pathname === tab.path ||
            !target.pathname.startsWith("/s/")) return;
        const basename = target.pathname.split("/").at(-1);
        if (basename.includes(".") && !/\.(md|markdown|mdown|mkd|mdx)$/i.test(basename)) {
          link.target = "_blank";
          link.rel = "noopener";
          return;
        }
        event.preventDefault();
        send("open", target.pathname, target.hash);
      });
    });
    frame = nextFrame;
    viewer.append(frame);
  }

  function renderTabs() {
    const keepFocus = tabBar.contains(document.activeElement);
    tabBar.replaceChildren();
    const activeIndex = tabs.findIndex((tab) => tab.path === active);
    for (const [index, tab] of tabs.entries()) {
      const item = document.createElement("div");
      item.className = "tab-item";
      const button = document.createElement("button");
      button.type = "button";
      button.id = `file-tab-${index}`;
      button.role = "tab";
      const duplicateName = tabs.some((other) => other.path !== tab.path && other.name === tab.name);
      button.textContent = duplicateName && tab.folder ? `${tab.name} · ${tab.folder}` : tab.name;
      button.title = tab.label;
      button.tabIndex = index === activeIndex ? 0 : -1;
      button.setAttribute("aria-selected", String(index === activeIndex));
      button.setAttribute("aria-controls", "viewer");
      button.addEventListener("click", () => send("select", tab.path));
      button.addEventListener("keydown", (event) => {
        const offsets = { ArrowLeft: -1, ArrowRight: 1, Home: -index, End: tabs.length - 1 - index };
        const offset = offsets[event.key];
        if (event.key === "Delete") {
          event.preventDefault();
          send("close", tab.path);
        } else if (Number.isInteger(offset)) {
          event.preventDefault();
          const target = tabs[(index + offset + tabs.length) % tabs.length];
          send("select", target.path);
        }
      });
      const detach = document.createElement("button");
      detach.type = "button";
      detach.className = "detach-tab";
      detach.textContent = "↗";
      detach.title = `Move ${tab.name} to a new window`;
      detach.setAttribute("aria-label", detach.title);
      detach.addEventListener("click", () => detachTab(tab));
      const close = document.createElement("button");
      close.type = "button";
      close.className = "close-tab";
      close.textContent = "×";
      close.title = `Close ${tab.name}`;
      close.setAttribute("aria-label", close.title);
      close.addEventListener("click", () => send("close", tab.path));
      item.classList.toggle("active", index === activeIndex);
      item.append(button, detach, close);
      tabBar.append(item);
    }
    if (activeIndex === -1) {
      viewer.removeAttribute("aria-labelledby");
    } else {
      const selected = document.getElementById(`file-tab-${activeIndex}`);
      viewer.setAttribute("aria-labelledby", selected.id);
      selected.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (keepFocus) selected.focus({ preventScroll: true });
    }
  }

  const events = new EventSource(`/api/workspace/events?${query}`);
  events.onmessage = (event) => {
    const next = JSON.parse(event.data);
    tabs = next.tabs;
    renderViewer(tabs.find((tab) => tab.path === next.active));
    const openPaths = new Set(tabs.map((tab) => tab.path));
    for (const key of positions.keys()) if (!openPaths.has(key)) positions.delete(key);
    renderTabs();
    setStatus(active ? "" : "No open Markdown files.");
    if (next.focus) window.focus();
  };
  events.onerror = () => setStatus("Connection lost. Reconnecting to Markdown Preview…");
  window.addEventListener("keydown", cycleTab);
  window.addEventListener("pagehide", rememberPosition);
})();
