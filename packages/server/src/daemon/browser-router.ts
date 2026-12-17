import {
  type BackendCapabilities,
  type BrowserBrand,
  type BrowserInfo,
  BrowserUseError,
  type ConnectedTab,
  type DownloadInfo,
  type JsonObject,
  type JsonValue,
} from "@browser-use/protocol";
import type { BrowserProfile } from "../config";
import type { BrowserBackend, CdpEventListener } from "./backend";

/** One browser the router fronts: the live extension peer or a daemon-launched browser. */
export interface RouterBrowser {
  browserId: string;
  backend: BrowserBackend;
  kind: "live" | "launched";
  brand?: BrowserBrand;
  headless?: boolean;
  profile?: BrowserProfile;
  /** True for browsers started through `browser_launch` (closed by the last-client reaper). */
  runtime?: boolean;
}

interface TabTarget {
  entry: RouterBrowser;
  local: number;
}

interface DownloadMapping {
  downloadId: number;
  sequence: number;
}

/**
 * Fronts several browsers as one `BrowserBackend`. Every sub-backend numbers its tabs from its own
 * counter, so the router hands out globally unique tab ids (never reused) and translates both ways.
 */
export class BrowserRouter implements BrowserBackend {
  readonly #primary: RouterBrowser;
  readonly #entries = new Map<string, RouterBrowser>();
  readonly #offs = new Map<string, (() => void)[]>();
  readonly #toTarget = new Map<number, TabTarget>();
  readonly #toGlobal = new Map<RouterBrowser, Map<number, number>>();
  readonly #downloads = new Map<RouterBrowser, Map<number, DownloadMapping>>();
  readonly #tabListeners = new Set<(tabs: ConnectedTab[]) => void>();
  readonly #removedListeners = new Set<(tabId: number) => void>();
  readonly #downloadListeners = new Set<(downloads: DownloadInfo[]) => void>();
  #nextTab = 0;
  #nextDownload = 0;
  #nextSequence = 0;
  #closePromise: Promise<void> | undefined;

  constructor(primary: RouterBrowser) {
    this.#primary = primary;
    this.register(primary);
  }

  get kind(): BrowserBackend["kind"] {
    return this.#primary.backend.kind;
  }

  get browserName(): string | undefined {
    return this.#primary.backend.browserName;
  }

  get capabilities(): BackendCapabilities {
    const extensions = [...this.#entries.values()].some(
      (entry) => entry.backend.capabilities.extensions,
    );
    return { ...this.#primary.backend.capabilities, extensions };
  }

  entries(): RouterBrowser[] {
    return [...this.#entries.values()];
  }

  browser(browserId: string): RouterBrowser | undefined {
    return this.#entries.get(browserId);
  }

  register(browser: RouterBrowser): void {
    if (this.#entries.has(browser.browserId)) {
      throw new BrowserUseError("INTERNAL", `Browser ${browser.browserId} is already registered`);
    }
    this.#entries.set(browser.browserId, browser);
    this.#toGlobal.set(browser, new Map());
    this.#downloads.set(browser, new Map());
    this.#offs.set(browser.browserId, [
      browser.backend.onTabsChanged(() => {
        this.#emitTabs();
      }),
      browser.backend.onTabRemoved((local) => {
        this.#onLocalTabRemoved(browser, local);
      }),
      browser.backend.onDownloadsChanged(() => {
        this.#emitDownloads();
      }),
    ]);
    this.#emitTabs();
  }

  /** Forgets a browser without closing it: its tabs are reported removed and its ids retired. */
  unregister(browserId: string): void {
    const entry = this.#entries.get(browserId);
    if (!entry) return;
    for (const off of this.#offs.get(browserId) ?? []) off();
    this.#offs.delete(browserId);
    this.#entries.delete(browserId);
    const locals = this.#toGlobal.get(entry) ?? new Map<number, number>();
    this.#toGlobal.delete(entry);
    this.#downloads.delete(entry);
    for (const global of locals.values()) {
      this.#toTarget.delete(global);
      for (const listener of this.#removedListeners) listener(global);
    }
    this.#emitTabs();
  }

  describeBrowsers(): BrowserInfo[] {
    return [...this.#entries.values()].map((entry) => ({
      browserId: entry.browserId,
      kind: entry.kind,
      ...(entry.brand === undefined ? {} : { brand: entry.brand }),
      ...(entry.backend.browserName === undefined ? {} : { name: entry.backend.browserName }),
      ...(entry.headless === undefined ? {} : { headless: entry.headless }),
      ...(entry.profile === undefined ? {} : { profile: entry.profile }),
      connected: entry.backend.isConnected(),
      tabCount: entry.backend.listTabs().length,
      capabilities: entry.backend.capabilities,
    }));
  }

  isConnected(): boolean {
    return this.#primary.backend.isConnected();
  }

  listTabs(): ConnectedTab[] {
    const labelled = this.#entries.size > 1;
    return [...this.#entries.values()].flatMap((entry) =>
      entry.backend.listTabs().map((tab) => {
        const { parentTabId, ...rest } = tab;
        return {
          ...rest,
          tabId: this.#globalTab(entry, tab.tabId),
          ...(parentTabId === undefined
            ? {}
            : { parentTabId: this.#globalTab(entry, parentTabId) }),
          ...(labelled ? { browser: entry.browserId } : {}),
        };
      }),
    );
  }

  listDownloads(): DownloadInfo[] {
    const merged: DownloadInfo[] = [];
    for (const entry of this.#entries.values()) {
      const mappings = this.#downloads.get(entry) ?? new Map<number, DownloadMapping>();
      for (const item of entry.backend.listDownloads()) {
        let mapping = mappings.get(item.downloadId);
        if (!mapping) {
          mapping = { downloadId: ++this.#nextDownload, sequence: ++this.#nextSequence };
          mappings.set(item.downloadId, mapping);
        }
        merged.push({ ...item, downloadId: mapping.downloadId, sequence: mapping.sequence });
      }
    }
    return merged.sort((a, b) => a.sequence - b.sequence);
  }

  async openTab(url: string): Promise<number> {
    return this.#openIn(this.#defaultEntry(), url);
  }

  async openTabIn(browserId: string, url: string): Promise<number> {
    const entry = this.#entries.get(browserId);
    if (!entry) {
      throw new BrowserUseError("INVALID_ARGUMENT", `Unknown browser "${browserId}"`, {
        hint: "Call browser_browsers to see the open browsers.",
      });
    }
    return this.#openIn(entry, url);
  }

  async closeTab(tabId: number): Promise<void> {
    const { entry, local } = this.#target(tabId);
    await entry.backend.closeTab(local);
  }

  async isFileAccessAllowed(tabId?: number): Promise<boolean> {
    if (tabId === undefined) return this.#primary.backend.isFileAccessAllowed();
    const { entry, local } = this.#target(tabId);
    return entry.backend.isFileAccessAllowed(local);
  }

  async sendCommand(
    tabId: number,
    method: string,
    params: JsonObject,
    timeoutMs: number,
  ): Promise<JsonValue> {
    const { entry, local } = this.#target(tabId);
    return entry.backend.sendCommand(local, method, params, timeoutMs);
  }

  subscribe(tabId: number, listener: CdpEventListener): () => void {
    const { entry, local } = this.#target(tabId);
    return entry.backend.subscribe(local, listener);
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

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      const entries = [...this.#entries.values()];
      await Promise.all(entries.map((entry) => entry.backend.close().catch(() => undefined)));
    })();
    return this.#closePromise;
  }

  /** Global id of one of an entry's tabs, allocating it the first time the tab is seen. */
  globalTab(entry: RouterBrowser, local: number): number {
    return this.#globalTab(entry, local);
  }

  #globalTab(entry: RouterBrowser, local: number): number {
    const locals = this.#toGlobal.get(entry);
    if (!locals) {
      throw new BrowserUseError("INTERNAL", `Browser ${entry.browserId} is not registered`);
    }
    let global = locals.get(local);
    if (global === undefined) {
      global = ++this.#nextTab;
      locals.set(local, global);
      this.#toTarget.set(global, { entry, local });
    }
    return global;
  }

  #target(tabId: number): TabTarget {
    const target = this.#toTarget.get(tabId);
    if (!target) {
      throw new BrowserUseError("TAB_NOT_CONNECTED", `Tab ${tabId} is not connected`, {
        hint: "Call browser_tabs to see the tabs you control.",
      });
    }
    return target;
  }

  /** Live browser if connected, else the first connected launched one, else the live entry's own error. */
  #defaultEntry(): RouterBrowser {
    const entries = [...this.#entries.values()];
    const live = entries.find((entry) => entry.kind === "live");
    if (live?.backend.isConnected()) return live;
    const launched = entries.find(
      (entry) => entry.kind === "launched" && entry.backend.isConnected(),
    );
    if (launched) return launched;
    if (live) return live;
    throw new BrowserUseError("BRIDGE_DISCONNECTED", "No browser is open", {
      hint: "Call browser_launch to start a browser.",
    });
  }

  async #openIn(entry: RouterBrowser, url: string): Promise<number> {
    return this.#globalTab(entry, await entry.backend.openTab(url));
  }

  #onLocalTabRemoved(entry: RouterBrowser, local: number): void {
    const global = this.#toGlobal.get(entry)?.get(local);
    if (global === undefined) {
      this.#emitTabs();
      return;
    }
    this.#toGlobal.get(entry)?.delete(local);
    this.#toTarget.delete(global);
    for (const listener of this.#removedListeners) listener(global);
    this.#emitTabs();
  }

  #emitTabs(): void {
    if (this.#tabListeners.size === 0) return;
    const tabs = this.listTabs();
    for (const listener of this.#tabListeners) listener(tabs);
  }

  #emitDownloads(): void {
    if (this.#downloadListeners.size === 0) return;
    const downloads = this.listDownloads();
    for (const listener of this.#downloadListeners) listener(downloads);
  }
}
