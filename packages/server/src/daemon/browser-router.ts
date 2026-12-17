import {
  type BackendCapabilities,
  type BrowserBrand,
  type BrowserInfo,
  type BrowserList,
  BrowserUseError,
  type ConnectedTab,
  type DownloadInfo,
  type JsonObject,
  type JsonValue,
} from "@browser-use/protocol";
import type { BrowserProfile } from "../config";
import type {
  BrowserBackend,
  BrowserCatalog,
  BrowserManager,
  CdpEventListener,
  ExtensionOps,
  LaunchedBrowser,
  LaunchRequest,
  ResolvedLaunchRequest,
} from "./backend";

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
  /** The backend's own sequence when `sequence` was assigned; a change means the item updated. */
  source: number;
}

export interface BrowserRouterOptions {
  /** Cap on launched browsers, the primary included; 0 or unset is unlimited. */
  maxLaunched?: number;
  catalog?: BrowserCatalog;
  launch?: (request: ResolvedLaunchRequest) => Promise<LaunchedBrowser>;
}

/**
 * Fronts several browsers as one `BrowserBackend`. Every sub-backend numbers its tabs from its own
 * counter, so the router hands out globally unique tab ids (never reused) and translates both ways.
 */
export class BrowserRouter implements BrowserBackend, BrowserManager {
  readonly #primary: RouterBrowser;
  readonly #options: BrowserRouterOptions;
  readonly #brandCounts = new Map<string, number>();
  #launchQueue: Promise<unknown> = Promise.resolve();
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

  constructor(primary: RouterBrowser, options: BrowserRouterOptions = {}) {
    this.#primary = primary;
    this.#options = options;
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
    const numbered = /^(.+)-(\d+)$/.exec(browser.browserId);
    if (numbered?.[1] !== undefined && numbered[2] !== undefined) {
      this.#brandCounts.set(
        numbered[1],
        Math.max(this.#brandCounts.get(numbered[1]) ?? 0, Number(numbered[2])),
      );
    }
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

  async listBrowsers(): Promise<BrowserList> {
    return {
      browsers: this.describeBrowsers(),
      installed: (await this.#options.catalog?.installed()) ?? [],
      maxLaunched: this.#options.maxLaunched ?? 0,
    };
  }

  /** Launches are serialised so concurrent calls cannot both take the last slot. */
  launchBrowser(request: LaunchRequest): Promise<BrowserInfo> {
    const run = this.#launchQueue.then(() => this.#launch(request));
    this.#launchQueue = run.catch(() => undefined);
    return run;
  }

  async closeBrowser(browserId: string): Promise<void> {
    const entry = this.#entries.get(browserId);
    if (entry && entry === this.#primary && entry.kind === "launched") {
      throw new BrowserUseError(
        "INVALID_ARGUMENT",
        "The browser Browser Use started with cannot be closed from here",
        { hint: "Close browsers you started with browser_launch; this one ends with the daemon." },
      );
    }
    if (entry?.kind !== "launched") {
      throw new BrowserUseError(
        "INVALID_ARGUMENT",
        entry ? "The live browser cannot be closed from here" : `Unknown browser "${browserId}"`,
        { hint: "Call browser_browsers to see the launched browsers you can close." },
      );
    }
    await entry.backend.close().catch(() => undefined);
    this.unregister(browserId);
  }

  async closeRuntimeBrowsers(): Promise<void> {
    const runtime = [...this.#entries.values()].filter((entry) => entry.runtime === true);
    await Promise.all(runtime.map((entry) => this.closeBrowser(entry.browserId)));
  }

  /** Extension control exists while any browser has it; calls route to the right browser. */
  get extensions(): ExtensionOps | undefined {
    return this.#withExtensions().length === 0 ? undefined : this.#extensionOps;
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
          mapping = {
            downloadId: ++this.#nextDownload,
            sequence: ++this.#nextSequence,
            source: item.sequence,
          };
          mappings.set(item.downloadId, mapping);
        } else if (mapping.source !== item.sequence) {
          // Updated since last listed (e.g. finished): waits compare sequences, so move it forward.
          mapping.source = item.sequence;
          mapping.sequence = ++this.#nextSequence;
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
    global ??= ++this.#nextTab;
    locals.set(local, global);
    // Also revives an id that was suspended while the live peer was down.
    if (!this.#toTarget.has(global)) this.#toTarget.set(global, { entry, local });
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

  async #launch(request: LaunchRequest): Promise<BrowserInfo> {
    const { catalog, launch } = this.#options;
    if (!catalog || !launch) {
      throw new BrowserUseError("INTERNAL", "Launching browsers is not configured");
    }
    const installed = await catalog.installed();
    const brand = request.brand ?? (await catalog.defaultBrand());
    if (brand === undefined || !installed.some((item) => item.brand === brand)) {
      const names = installed.map((item) => item.brand).join(", ") || "none";
      throw new BrowserUseError(
        "INVALID_ARGUMENT",
        `Browser "${request.brand ?? "default"}" is not installed`,
        { hint: `Installed browsers: ${names}. Call browser_browsers to see them.` },
      );
    }
    const launchedEntries = [...this.#entries.values()].filter(
      (entry) => entry.kind === "launched",
    );
    const max = this.#options.maxLaunched ?? 0;
    if (max > 0 && launchedEntries.length >= max) {
      throw new BrowserUseError(
        "LIMIT_EXCEEDED",
        `Already running ${String(launchedEntries.length)} launched browsers (limit ${String(max)})`,
        {
          hint: "Close one with browser_close_browser, or raise BROWSER_USE_MAX_BROWSERS (0 is unlimited).",
        },
      );
    }
    if (
      request.profile === "default" &&
      launchedEntries.some((entry) => entry.brand === brand && entry.profile === "default")
    ) {
      throw new BrowserUseError(
        "INVALID_ARGUMENT",
        `A ${brand} browser is already using the default profile`,
        { hint: 'Use profile "guest", or close the other browser first.' },
      );
    }

    const launched = await launch({ ...request, brand });
    const count = (this.#brandCounts.get(brand) ?? 0) + 1;
    const browserId = `${brand}-${String(count)}`;
    this.register({
      browserId,
      backend: launched.backend,
      kind: "launched",
      brand,
      headless: request.headless,
      profile: request.profile,
      runtime: true,
    });
    const off = launched.backend.onDisconnected?.(() => {
      this.unregister(browserId);
    });
    if (off) this.#offs.get(browserId)?.push(off);
    if (!launched.backend.isConnected()) this.unregister(browserId);
    const info = this.describeBrowsers().find((item) => item.browserId === browserId);
    return (
      info ?? {
        browserId,
        kind: "launched",
        brand,
        name: launched.name,
        connected: false,
        tabCount: 0,
        capabilities: launched.backend.capabilities,
      }
    );
  }

  #withExtensions(): RouterBrowser[] {
    return [...this.#entries.values()].filter((entry) => entry.backend.extensions !== undefined);
  }

  #opsOf(entry: RouterBrowser): ExtensionOps {
    const ops = entry.backend.extensions;
    if (!ops) {
      throw new BrowserUseError(
        "UNSUPPORTED_CAPABILITY",
        `Extension control is not available in browser ${entry.browserId}`,
        { hint: "Extension control needs a launched browser with at least one enabled extension." },
      );
    }
    return ops;
  }

  readonly #extensionOps: ExtensionOps = {
    listExtensions: async () => {
      const entries = this.#withExtensions();
      const tag = entries.length > 1;
      const lists = await Promise.all(
        entries.map(async (entry) =>
          (await this.#opsOf(entry).listExtensions()).map((info) =>
            tag ? { ...info, browser: entry.browserId } : info,
          ),
        ),
      );
      return lists.flat();
    },
    openDevTools: async (tabId, panel) => {
      const { entry, local } = this.#target(tabId);
      return this.#globalTab(entry, await this.#opsOf(entry).openDevTools(local, panel));
    },
    openExtension: async ({ browser, tabId, ...rest }) => {
      let entry: RouterBrowser;
      let local: number | undefined;
      if (tabId !== undefined) {
        const target = this.#target(tabId);
        entry = target.entry;
        local = target.local;
        if (browser !== undefined && browser !== entry.browserId) {
          throw new BrowserUseError(
            "INVALID_ARGUMENT",
            `Tab ${String(tabId)} is in browser "${entry.browserId}", not "${browser}"`,
            { hint: "Omit browser when you pass a tabId." },
          );
        }
      } else if (browser === undefined) {
        const candidates = this.#withExtensions();
        const only = candidates[0];
        if (!only) {
          throw new BrowserUseError(
            "UNSUPPORTED_CAPABILITY",
            "Extension control is not available",
            {
              hint: "Extension control needs a launched browser with at least one enabled extension.",
            },
          );
        }
        if (candidates.length > 1) {
          throw new BrowserUseError(
            "INVALID_ARGUMENT",
            "More than one browser has extensions; say which one",
            {
              hint: `Pass browser: one of ${candidates.map((item) => item.browserId).join(", ")}.`,
            },
          );
        }
        entry = only;
      } else {
        const named = this.#entries.get(browser);
        if (!named) {
          throw new BrowserUseError("INVALID_ARGUMENT", `Unknown browser "${browser}"`, {
            hint: "Call browser_browsers to see the open browsers.",
          });
        }
        entry = named;
      }
      const opened = await this.#opsOf(entry).openExtension({
        ...rest,
        ...(local === undefined ? {} : { tabId: local }),
      });
      return this.#globalTab(entry, opened);
    },
  };

  #onLocalTabRemoved(entry: RouterBrowser, local: number): void {
    const global = this.#toGlobal.get(entry)?.get(local);
    if (global === undefined) {
      this.#emitTabs();
      return;
    }
    // A live peer that drops reports every tab removed. Chrome keeps its tab ids across a worker
    // restart, so the id is only suspended: it stops working now and comes back with the tab.
    const suspended = entry.kind === "live" && !entry.backend.isConnected();
    if (!suspended) this.#toGlobal.get(entry)?.delete(local);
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
