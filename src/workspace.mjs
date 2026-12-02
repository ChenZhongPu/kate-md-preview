import { randomBytes } from "node:crypto";

const STARTUP_LEASE_MS = 10_000;
const workspaceId = () => randomBytes(24).toString("hex");

export function createWorkspaces() {
  const byBrowser = new Map();
  const byId = new Map();

  function publish(workspace, focus = false) {
    const message = snapshot(workspace, focus);
    for (const client of workspace.clients) client.write(message);
  }

  function snapshot(workspace, focus = false) {
    return `data: ${JSON.stringify({
      tabs: [...workspace.tabs.values()],
      active: workspace.active,
      focus,
    })}\n\n`;
  }

  function addTab(workspace, tab, focus = false) {
    workspace.tabs.set(tab.path, { ...workspace.tabs.get(tab.path), ...tab });
    workspace.active = tab.path;
    publish(workspace, focus);
  }

  return {
    get: (id) => byId.get(id),
    open(browser, tab) {
      let workspace = byBrowser.get(browser);
      if (!workspace) {
        workspace = { id: workspaceId(), tabs: new Map(), clients: new Set(), active: null, attempt: null };
        byBrowser.set(browser, workspace);
        byId.set(workspace.id, workspace);
      }

      addTab(workspace, tab, true);
      if (workspace.clients.size || (workspace.attempt && workspace.attempt.expires > Date.now())) {
        return { id: workspace.id, launch: false };
      }
      workspace.attempt = { token: workspaceId(), expires: Date.now() + STARTUP_LEASE_MS };
      return { id: workspace.id, launch: true, attempt: workspace.attempt.token };
    },
    launchFailed(workspace, attempt) {
      if (workspace.attempt?.token === attempt) workspace.attempt = null;
    },
    subscribe(workspace, client) {
      workspace.clients.add(client);
      workspace.attempt = null;
      client.write(snapshot(workspace));
      return () => workspace.clients.delete(client);
    },
    hasSession(workspace, sessionId) {
      return [...workspace.tabs.keys()].some((path) => path.startsWith(`/s/${sessionId}/`));
    },
    addTab,
    select(workspace, path) {
      if (!workspace.tabs.has(path)) return false;
      workspace.active = path;
      publish(workspace);
      return true;
    },
    close(workspace, path) {
      const tabs = [...workspace.tabs.keys()];
      if (!workspace.tabs.delete(path)) return false;
      if (workspace.active === path) {
        const index = tabs.indexOf(path);
        workspace.active = tabs[index + 1] ?? tabs[index - 1] ?? null;
      }
      publish(workspace);
      return true;
    },
  };
}
