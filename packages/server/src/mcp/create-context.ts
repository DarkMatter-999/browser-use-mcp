import { InMemoryRefStore } from "../refs/ref-store";
import { NullPointer } from "../pointer/null-pointer";
import { OverlayPointer } from "../pointer/overlay-pointer";
import type { DaemonApi, ToolContext } from "./context";

export function createToolContext(api: DaemonApi, options: { pointer: boolean }): ToolContext {
  return {
    listTabs: () => api.listTabs(),
    status: () => api.status(),
    openTab: (url, browser) => api.openTab(url, browser),
    closeTab: (tabId) => api.closeTab(tabId),
    isFileAccessAllowed: (tabId) => api.isFileAccessAllowed(tabId),
    sendCommand: (tabId, method, params, timeoutMs) =>
      api.sendCommand(tabId, method, params, timeoutMs),
    listDownloads: () => api.listDownloads(),
    listExtensions: () => api.listExtensions(),
    openDevTools: (tabId, panel) => api.openDevTools(tabId, panel),
    openExtension: (args) => api.openExtension(args),
    listBrowsers: () => api.listBrowsers(),
    launchBrowser: (args) => api.launchBrowser(args),
    closeBrowser: (browserId) => api.closeBrowser(browserId),
    subscribe: (tabId, listener) => api.subscribe(tabId, listener),
    onTabRemoved: (listener) => api.onTabRemoved(listener),
    refs: new InMemoryRefStore(),
    pointer: options.pointer ? new OverlayPointer(api, true) : new NullPointer(),
  };
}
