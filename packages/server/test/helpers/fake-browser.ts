import type {
  BackendCapabilities,
  ConnectedTab,
  DownloadInfo,
  JsonObject,
  JsonValue,
} from "@browser-use/protocol";
import type { BrowserBackend, CdpEventListener, ExtensionOps } from "../../src/daemon/backend";

/** A scriptable in-memory backend whose local tab ids count up from 1, like the real launch backend. */
export class FakeBrowser implements BrowserBackend {
  kind: "extension" | "headless";
  browserName: string | undefined;
  connected = true;
  extensions: ExtensionOps | undefined;
  capabilitiesOverride: Partial<BackendCapabilities> = {};
  tabs = new Map<number, ConnectedTab>();
  downloads: DownloadInfo[] = [];
  commands: { tabId: number; method: string; params: JsonObject }[] = [];
  closed = 0;
  fileAccessCalls: (number | undefined)[] = [];
  #nextTab = 1;
  readonly #subscribers = new Map<number, Set<CdpEventListener>>();
  readonly #tabListeners = new Set<(tabs: ConnectedTab[]) => void>();
  readonly #removedListeners = new Set<(tabId: number) => void>();
  readonly #downloadListeners = new Set<(downloads: DownloadInfo[]) => void>();
  readonly #disconnectListeners = new Set<() => void>();

  constructor(kind: "extension" | "headless" = "headless", browserName?: string) {
    this.kind = kind;
    this.browserName = browserName;
  }

  get capabilities(): BackendCapabilities {
    return {
      cdp: true,
      downloads: true,
      dialogs: true,
      fileAccess: true,
      pointer: true,
      extensions: this.extensions !== undefined,
      ...this.capabilitiesOverride,
    };
  }

  addTab(fields: Partial<ConnectedTab> = {}): number {
    const tabId = this.#nextTab++;
    this.tabs.set(tabId, { tabId, url: "about:blank", title: "", ...fields });
    this.emitTabs();
    return tabId;
  }

  /** Re-registers a tab under a specific local id, like an extension reconnecting. */
  restoreTab(tabId: number, fields: Partial<ConnectedTab> = {}): void {
    this.tabs.set(tabId, { tabId, url: "about:blank", title: "", ...fields });
    this.emitTabs();
  }

  removeTab(tabId: number): void {
    this.tabs.delete(tabId);
    for (const listener of this.#removedListeners) listener(tabId);
    this.emitTabs();
  }

  setDownloads(downloads: DownloadInfo[]): void {
    this.downloads = downloads;
    for (const listener of this.#downloadListeners) listener(downloads);
  }

  emitTabs(): void {
    for (const listener of this.#tabListeners) listener(this.listTabs());
  }

  emitEvent(tabId: number, method: string, params: JsonObject): void {
    for (const listener of this.#subscribers.get(tabId) ?? []) listener(method, params);
  }

  /** Simulates the browser going away (crash or window closed). */
  disconnect(): void {
    this.connected = false;
    for (const listener of this.#disconnectListeners) listener();
  }

  isConnected(): boolean {
    return this.connected;
  }
  close(): Promise<void> {
    this.closed += 1;
    if (this.connected) this.disconnect();
    return Promise.resolve();
  }
  listTabs(): ConnectedTab[] {
    return [...this.tabs.values()];
  }
  listDownloads(): DownloadInfo[] {
    return this.downloads;
  }
  openTab(url: string): Promise<number> {
    if (!this.connected) return Promise.reject(new Error("not connected"));
    return Promise.resolve(this.addTab({ url }));
  }
  closeTab(tabId: number): Promise<void> {
    this.removeTab(tabId);
    return Promise.resolve();
  }
  isFileAccessAllowed(tabId?: number): Promise<boolean> {
    this.fileAccessCalls.push(tabId);
    return Promise.resolve(true);
  }
  sendCommand(tabId: number, method: string, params: JsonObject): Promise<JsonValue> {
    this.commands.push({ tabId, method, params });
    return Promise.resolve({ echoed: method, tabId });
  }
  subscribe(tabId: number, listener: CdpEventListener): () => void {
    const set = this.#subscribers.get(tabId) ?? new Set<CdpEventListener>();
    set.add(listener);
    this.#subscribers.set(tabId, set);
    return () => {
      set.delete(listener);
    };
  }
  onTabsChanged(listener: (tabs: ConnectedTab[]) => void): () => void {
    this.#tabListeners.add(listener);
    return () => {
      this.#tabListeners.delete(listener);
    };
  }
  onTabRemoved(listener: (tabId: number) => void): () => void {
    this.#removedListeners.add(listener);
    return () => {
      this.#removedListeners.delete(listener);
    };
  }
  onDownloadsChanged(listener: (downloads: DownloadInfo[]) => void): () => void {
    this.#downloadListeners.add(listener);
    return () => {
      this.#downloadListeners.delete(listener);
    };
  }
  onDisconnected(listener: () => void): () => void {
    this.#disconnectListeners.add(listener);
    return () => {
      this.#disconnectListeners.delete(listener);
    };
  }
}
