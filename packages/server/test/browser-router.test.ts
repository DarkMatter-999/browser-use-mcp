import type {
  BrowserBrand,
  ConnectedTab,
  DownloadInfo,
  ExtensionInfo,
} from "@browser-use/protocol";
import { describe, expect, it } from "vitest";
import type { ExtensionOps, ResolvedLaunchRequest } from "../src/daemon/backend";
import { BrowserRouter, type RouterBrowser } from "../src/daemon/browser-router";
import { FakeBrowser } from "./helpers/fake-browser";

function entry(
  browserId: string,
  backend: FakeBrowser,
  kind: "live" | "launched" = "launched",
): RouterBrowser {
  return { browserId, backend, kind };
}

function setup() {
  const live = new FakeBrowser("extension");
  const launched = new FakeBrowser("headless", "Chromium");
  const router = new BrowserRouter(entry("live", live, "live"));
  router.register(entry("chromium-1", launched));
  return { live, launched, router };
}

const download = (downloadId: number, sequence: number): DownloadInfo => ({
  downloadId,
  filename: `f${String(downloadId)}`,
  url: "https://x/",
  state: "complete",
  bytesReceived: 1,
  totalBytes: 1,
  sequence,
});

describe("BrowserRouter ids and routing", () => {
  it("gives tabs that share a local id different global ids and routes commands back", async () => {
    const { live, launched, router } = setup();
    live.addTab({ url: "https://live/" });
    launched.addTab({ url: "https://launched/" });
    const [a, b] = router.listTabs();
    expect(a?.tabId).not.toBe(b?.tabId);
    await router.sendCommand(a?.tabId ?? 0, "Page.reload", {}, 1000);
    await router.sendCommand(b?.tabId ?? 0, "Page.stop", {}, 1000);
    expect(live.commands).toEqual([{ tabId: 1, method: "Page.reload", params: {} }]);
    expect(launched.commands).toEqual([{ tabId: 1, method: "Page.stop", params: {} }]);
  });

  it("keeps a tab's global id across listTabs calls", () => {
    const { launched, router } = setup();
    launched.addTab();
    const first = router.listTabs()[0]?.tabId;
    expect(router.listTabs()[0]?.tabId).toBe(first);
  });

  it("sets browser on tabs only while more than one browser is registered", () => {
    const live = new FakeBrowser("extension");
    const router = new BrowserRouter(entry("live", live, "live"));
    live.addTab();
    expect(router.listTabs()[0]).not.toHaveProperty("browser");
    const launched = new FakeBrowser("headless");
    router.register(entry("chromium-1", launched));
    launched.addTab();
    expect(router.listTabs().map((tab) => tab.browser)).toEqual(["live", "chromium-1"]);
    router.unregister("chromium-1");
    expect(router.listTabs()[0]).not.toHaveProperty("browser");
  });

  it("remaps parentTabId to the parent's global id", () => {
    const { launched, router } = setup();
    const parent = launched.addTab();
    launched.addTab({ kind: "devtools_panel", parentTabId: parent });
    const tabs = router.listTabs();
    expect(tabs[1]?.parentTabId).toBe(tabs[0]?.tabId);
  });

  it("answers TAB_NOT_CONNECTED for a removed tab's id and never reuses it", async () => {
    const { live, launched, router } = setup();
    const local = launched.addTab();
    const gone = router.listTabs()[0]?.tabId ?? 0;
    launched.removeTab(local);
    live.addTab();
    launched.addTab();
    const ids = router.listTabs().map((tab) => tab.tabId);
    expect(ids).not.toContain(gone);
    await expect(router.sendCommand(gone, "Page.reload", {}, 1000)).rejects.toMatchObject({
      code: "TAB_NOT_CONNECTED",
    });
    expect(live.commands).toEqual([]);
  });

  it("keeps a live browser's tab ids across a peer reconnect and refuses them while it is down", async () => {
    const { live, router } = setup();
    const local = live.addTab({ url: "https://live/" });
    const global = router.listTabs()[0]?.tabId ?? 0;
    const removed: number[] = [];
    router.onTabRemoved((tabId) => removed.push(tabId));

    // The extension peer drops: the backend reports every tab removed while disconnected.
    live.connected = false;
    live.removeTab(local);
    expect(removed).toEqual([global]);
    await expect(router.sendCommand(global, "Page.reload", {}, 1000)).rejects.toMatchObject({
      code: "TAB_NOT_CONNECTED",
    });

    // The worker restarts and registers the same Chrome tab again.
    live.connected = true;
    live.restoreTab(local, { url: "https://live/" });
    expect(router.listTabs().map((tab) => tab.tabId)).toEqual([global]);
    await expect(router.sendCommand(global, "Page.reload", {}, 1000)).resolves.toBeDefined();
    expect(live.commands).toEqual([{ tabId: local, method: "Page.reload", params: {} }]);
  });

  it("retires a live tab's id when the tab is closed while the peer is connected", () => {
    const { live, router } = setup();
    const local = live.addTab();
    const global = router.listTabs()[0]?.tabId ?? 0;
    live.removeTab(local);
    live.restoreTab(local);
    expect(router.listTabs()[0]?.tabId).not.toBe(global);
  });

  it("emits tabRemoved with the global id when a backend removes a tab", () => {
    const { launched, router } = setup();
    const local = launched.addTab();
    const global = router.listTabs()[0]?.tabId;
    const removed: number[] = [];
    router.onTabRemoved((tabId) => removed.push(tabId));
    launched.removeTab(local);
    expect(removed).toEqual([global]);
  });

  it("unregister emits tabRemoved for each of the entry's tabs and tabsChanged once", () => {
    const { launched, router } = setup();
    launched.addTab();
    launched.addTab();
    const globals = router.listTabs().map((tab) => tab.tabId);
    const removed: number[] = [];
    const changes: ConnectedTab[][] = [];
    router.onTabRemoved((tabId) => removed.push(tabId));
    router.onTabsChanged((tabs) => changes.push(tabs));
    router.unregister("chromium-1");
    expect(removed).toEqual(globals);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual([]);
  });

  it("delivers events only for the routed tab and stops after unsubscribe", () => {
    const { live, launched, router } = setup();
    live.addTab();
    launched.addTab();
    const [a, b] = router.listTabs();
    const seen: string[] = [];
    const off = router.subscribe(b?.tabId ?? 0, (method) => seen.push(method));
    live.emitEvent(1, "Live.event", {});
    launched.emitEvent(1, "Launched.event", {});
    off();
    launched.emitEvent(1, "After.off", {});
    expect(seen).toEqual(["Launched.event"]);
    expect(a?.tabId).not.toBe(b?.tabId);
  });

  it("subscribing to an unknown tab throws TAB_NOT_CONNECTED", () => {
    const { router } = setup();
    expect(() => router.subscribe(999, () => undefined)).toThrow(
      expect.objectContaining({ code: "TAB_NOT_CONNECTED" }) as Error,
    );
  });

  it("closeTab and isFileAccessAllowed route by global id", async () => {
    const { live, launched, router } = setup();
    live.addTab();
    launched.addTab();
    const b = router.listTabs()[1]?.tabId ?? 0;
    await router.isFileAccessAllowed(b);
    await router.isFileAccessAllowed();
    expect(launched.fileAccessCalls).toEqual([1]);
    expect(live.fileAccessCalls).toEqual([undefined]);
    await router.closeTab(b);
    expect(launched.tabs.size).toBe(0);
    expect(live.tabs.size).toBe(1);
  });

  it("openTab uses live when connected, else the first launched, else the live error, else BRIDGE_DISCONNECTED", async () => {
    const { live, launched, router } = setup();
    const first = await router.openTab("https://a/");
    expect(live.tabs.size).toBe(1);
    live.connected = false;
    await router.openTab("https://b/");
    expect(launched.tabs.size).toBe(1);
    launched.connected = false;
    await expect(router.openTab("https://c/")).rejects.toThrow("not connected");
    expect(first).toBeGreaterThan(0);

    const lonely = new FakeBrowser("headless");
    const empty = new BrowserRouter(entry("chromium-1", lonely));
    empty.unregister("chromium-1");
    await expect(empty.openTab("https://d/")).rejects.toMatchObject({
      code: "BRIDGE_DISCONNECTED",
    });
  });

  it("openTabIn opens in the named browser and rejects unknown ids", async () => {
    const { launched, router } = setup();
    await router.openTabIn("chromium-1", "https://a/");
    expect(launched.tabs.size).toBe(1);
    await expect(router.openTabIn("nope-9", "https://a/")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("downloads from two backends with the same local id get distinct ids and ordered sequences", () => {
    const { live, launched, router } = setup();
    live.setDownloads([download(1, 1)]);
    launched.setDownloads([download(1, 1)]);
    const merged = router.listDownloads();
    expect(merged).toHaveLength(2);
    expect(new Set(merged.map((item) => item.downloadId)).size).toBe(2);
    expect(merged.map((item) => item.sequence)).toEqual([1, 2]);
    expect(router.listDownloads().map((item) => item.downloadId)).toEqual(
      merged.map((item) => item.downloadId),
    );
  });

  it("gives a download a new sequence when its backend updates it, so waits see it finish", () => {
    const { launched, router } = setup();
    launched.setDownloads([{ ...download(1, 1), state: "in_progress" }]);
    const before = router.listDownloads()[0]?.sequence ?? 0;
    expect(router.listDownloads()[0]?.sequence).toBe(before);
    launched.setDownloads([download(1, 2)]);
    const after = router.listDownloads()[0];
    expect(after?.state).toBe("complete");
    expect(after?.sequence ?? 0).toBeGreaterThan(before);
  });

  it("capabilities.extensions is true when any entry has extension ops", () => {
    const { launched, router } = setup();
    expect(router.capabilities.extensions).toBe(false);
    launched.extensions = {
      listExtensions: () => Promise.resolve([]),
      openDevTools: () => Promise.resolve(1),
      openExtension: () => Promise.resolve(1),
    };
    expect(router.capabilities.extensions).toBe(true);
  });

  it("takes kind, browserName and isConnected from the primary", () => {
    const { live, router } = setup();
    expect(router.kind).toBe("extension");
    expect(router.browserName).toBeUndefined();
    live.connected = false;
    expect(router.isConnected()).toBe(false);
  });

  it("describeBrowsers reports each browser with its tab count", () => {
    const { launched, router } = setup();
    launched.addTab();
    const infos = router.describeBrowsers();
    expect(infos.map((info) => [info.browserId, info.kind, info.tabCount, info.connected])).toEqual(
      [
        ["live", "live", 0, true],
        ["chromium-1", "launched", 1, true],
      ],
    );
  });

  it("close closes every entry once and is idempotent", async () => {
    const { live, launched, router } = setup();
    await router.close();
    await router.close();
    expect(live.closed).toBe(1);
    expect(launched.closed).toBe(1);
  });
});

const extensionInfo = (id: string): ExtensionInfo => ({
  id: id.repeat(32).slice(0, 32),
  name: id,
  version: "1",
  hasPopup: true,
  hasOptionsPage: true,
  hasDevtoolsPage: false,
  siteAccessGranted: false,
});

/** Extension ops that open a surface tab (local id) in the given fake and record the call. */
function extOps(browser: FakeBrowser, info: ExtensionInfo) {
  const calls: unknown[] = [];
  const ops: ExtensionOps = {
    listExtensions: () => Promise.resolve([info]),
    openDevTools: (tabId, panel) => {
      calls.push({ devtools: tabId, panel });
      return Promise.resolve(browser.addTab({ kind: "devtools_panel", parentTabId: tabId }));
    },
    openExtension: (args) => {
      calls.push(args);
      return Promise.resolve(browser.addTab({ kind: "extension_page" }));
    },
  };
  return { ops, calls };
}

function at<T>(items: T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Missing item ${String(index)}`);
  return item;
}

function extensionsOf(router: BrowserRouter): ExtensionOps {
  const ops = router.extensions;
  if (!ops) throw new Error("Router has no extension ops");
  return ops;
}

describe("BrowserRouter lifecycle", () => {
  const catalog = {
    installed: () =>
      Promise.resolve([
        { brand: "chromium" as const, name: "Chromium" },
        { brand: "edge" as const, name: "Microsoft Edge" },
      ]),
    defaultBrand: () => Promise.resolve<BrowserBrand | undefined>("chromium"),
  };

  function lifecycle(options: { maxLaunched?: number; delayMs?: number } = {}) {
    const launched: FakeBrowser[] = [];
    const requests: ResolvedLaunchRequest[] = [];
    const live = new FakeBrowser("extension");
    const router = new BrowserRouter(entry("live", live, "live"), {
      maxLaunched: options.maxLaunched ?? 0,
      catalog,
      launch: async (request) => {
        requests.push(request);
        if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        const backend = new FakeBrowser("headless", request.brand);
        launched.push(backend);
        return { backend, brand: request.brand, name: request.brand };
      },
    });
    return { live, router, launched, requests };
  }

  const request = (extra: Partial<ResolvedLaunchRequest> = {}) => ({
    headless: true,
    profile: "guest" as const,
    ...extra,
  });

  it("registers launched browsers as chromium-1 then chromium-2", async () => {
    const { router } = lifecycle();
    const a = await router.launchBrowser(request({ brand: "chromium" }));
    const b = await router.launchBrowser(request({ brand: "chromium" }));
    expect([a.browserId, b.browserId]).toEqual(["chromium-1", "chromium-2"]);
    expect(a).toMatchObject({
      kind: "launched",
      brand: "chromium",
      headless: true,
      profile: "guest",
    });
    expect(router.browser("chromium-1")?.runtime).toBe(true);
  });

  it("continues numbering after a primary named <brand>-1", async () => {
    const primary = new FakeBrowser("headless", "Chromium");
    const router = new BrowserRouter(
      {
        browserId: "chromium-1",
        backend: primary,
        kind: "launched",
        brand: "chromium",
        profile: "default",
      },
      {
        catalog,
        launch: (req) =>
          Promise.resolve({ backend: new FakeBrowser(), brand: req.brand, name: "x" }),
      },
    );
    expect((await router.launchBrowser(request({ brand: "chromium" }))).browserId).toBe(
      "chromium-2",
    );
  });

  it("uses the default brand when none is given", async () => {
    const { router, requests } = lifecycle();
    await router.launchBrowser(request());
    expect(requests[0]?.brand).toBe("chromium");
  });

  it("rejects a brand that is not installed and lists the installed ones", async () => {
    const { router } = lifecycle();
    await expect(router.launchBrowser(request({ brand: "brave" }))).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      hint: expect.stringContaining("chromium") as string,
    });
  });

  it("counts the primary against the cap and rejects with LIMIT_EXCEEDED", async () => {
    const primary = new FakeBrowser("headless", "Chromium");
    const router = new BrowserRouter(
      {
        browserId: "chromium-1",
        backend: primary,
        kind: "launched",
        brand: "chromium",
        profile: "default",
      },
      {
        maxLaunched: 2,
        catalog,
        launch: (req) =>
          Promise.resolve({ backend: new FakeBrowser(), brand: req.brand, name: "x" }),
      },
    );
    await router.launchBrowser(request({ brand: "chromium" }));
    await expect(router.launchBrowser(request({ brand: "chromium" }))).rejects.toMatchObject({
      code: "LIMIT_EXCEEDED",
      hint: expect.stringContaining("BROWSER_USE_MAX_BROWSERS") as string,
    });
  });

  it("treats a cap of 0 as unlimited", async () => {
    const { router } = lifecycle({ maxLaunched: 0 });
    for (let i = 0; i < 6; i += 1) await router.launchBrowser(request({ brand: "chromium" }));
    expect(router.describeBrowsers()).toHaveLength(7);
  });

  it("with one slot left, two concurrent launches: one resolves, one is LIMIT_EXCEEDED", async () => {
    const { router } = lifecycle({ maxLaunched: 1, delayMs: 20 });
    const results = await Promise.allSettled([
      router.launchBrowser(request({ brand: "chromium" })),
      router.launchBrowser(request({ brand: "edge" })),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({ reason: { code: "LIMIT_EXCEEDED" } });
  });

  it("rejects a second default-profile launch of a brand but allows a guest of it", async () => {
    const { router } = lifecycle();
    await router.launchBrowser(request({ brand: "chromium", profile: "default" }));
    await expect(
      router.launchBrowser(request({ brand: "chromium", profile: "default" })),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      router.launchBrowser(request({ brand: "chromium", profile: "guest" })),
    ).resolves.toMatchObject({ browserId: "chromium-2" });
  });

  it("closeBrowser removes the browser and its tabs and leaves others working", async () => {
    const { live, router, launched } = lifecycle();
    await router.launchBrowser(request({ brand: "chromium" }));
    live.addTab();
    launched[0]?.addTab();
    const gone = router.listTabs()[1]?.tabId ?? 0;
    await router.closeBrowser("chromium-1");
    expect(launched[0]?.closed).toBe(1);
    expect(router.describeBrowsers().map((info) => info.browserId)).toEqual(["live"]);
    await expect(router.sendCommand(gone, "Page.reload", {}, 1000)).rejects.toMatchObject({
      code: "TAB_NOT_CONNECTED",
    });
    expect(router.listTabs()).toHaveLength(1);
  });

  it("closeBrowser rejects the browser the daemon started with", async () => {
    const primary = new FakeBrowser("headless", "Chromium");
    const router = new BrowserRouter(entry("chromium-1", primary));
    await expect(router.closeBrowser("chromium-1")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    expect(primary.closed).toBe(0);
  });

  it("closeBrowser rejects live and unknown ids", async () => {
    const { router } = lifecycle();
    await expect(router.closeBrowser("live")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(router.closeBrowser("nope-1")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("unregisters a browser whose backend disconnects, and its tab ids stop working", async () => {
    const { router, launched } = lifecycle();
    await router.launchBrowser(request({ brand: "chromium" }));
    launched[0]?.addTab();
    const gone = router.listTabs()[0]?.tabId ?? 0;
    const removed: number[] = [];
    router.onTabRemoved((tabId) => removed.push(tabId));
    launched[0]?.disconnect();
    expect(removed).toEqual([gone]);
    expect(router.describeBrowsers().map((info) => info.browserId)).toEqual(["live"]);
    await expect(router.sendCommand(gone, "x", {}, 1)).rejects.toMatchObject({
      code: "TAB_NOT_CONNECTED",
    });
  });

  it("closeRuntimeBrowsers closes only runtime entries", async () => {
    const { live, router, launched } = lifecycle();
    const other = new FakeBrowser("headless");
    router.register({ browserId: "edge-9", backend: other, kind: "launched", brand: "edge" });
    await router.launchBrowser(request({ brand: "chromium" }));
    await router.closeRuntimeBrowsers();
    expect(launched[0]?.closed).toBe(1);
    expect(other.closed).toBe(0);
    expect(live.closed).toBe(0);
    expect(router.describeBrowsers().map((info) => info.browserId)).toEqual(["live", "edge-9"]);
  });

  it("listBrowsers includes installed brands and maxLaunched", async () => {
    const { router } = lifecycle({ maxLaunched: 3 });
    const list = await router.listBrowsers();
    expect(list.maxLaunched).toBe(3);
    expect(list.installed.map((item) => item.brand)).toEqual(["chromium", "edge"]);
    expect(list.browsers.map((info) => info.browserId)).toEqual(["live"]);
  });

  describe("extension ops", () => {
    it("is undefined until some browser has extension ops", async () => {
      const { router, launched } = lifecycle();
      expect(router.extensions).toBeUndefined();
      await router.launchBrowser(request({ brand: "chromium" }));
      at(launched, 0).extensions = extOps(at(launched, 0), extensionInfo("a")).ops;
      expect(router.extensions).toBeDefined();
    });

    it("listExtensions tags results with browser when several browsers have extensions", async () => {
      const { router, launched } = lifecycle();
      await router.launchBrowser(request({ brand: "chromium" }));
      await router.launchBrowser(request({ brand: "edge" }));
      at(launched, 0).extensions = extOps(at(launched, 0), extensionInfo("a")).ops;
      at(launched, 1).extensions = extOps(at(launched, 1), extensionInfo("b")).ops;
      const list = await extensionsOf(router).listExtensions();
      expect(list.map((item) => item.browser)).toEqual(["chromium-1", "edge-1"]);
    });

    it("openDevTools routes to the tab's browser and returns a global id", async () => {
      const { live, router, launched } = lifecycle();
      await router.launchBrowser(request({ brand: "chromium" }));
      const ext = extOps(at(launched, 0), extensionInfo("a"));
      at(launched, 0).extensions = ext.ops;
      live.addTab();
      at(launched, 0).addTab();
      const page = router.listTabs()[1]?.tabId ?? 0;
      const surface = await extensionsOf(router).openDevTools(page, "Panel");
      expect(ext.calls).toEqual([{ devtools: 1, panel: "Panel" }]);
      const tabs = router.listTabs();
      expect(tabs.find((tab) => tab.tabId === surface)?.parentTabId).toBe(page);
    });

    it("openDevTools on a tab of a browser without extensions is UNSUPPORTED_CAPABILITY", async () => {
      const { live, router, launched } = lifecycle();
      await router.launchBrowser(request({ brand: "chromium" }));
      at(launched, 0).extensions = extOps(at(launched, 0), extensionInfo("a")).ops;
      live.addTab();
      await expect(
        extensionsOf(router).openDevTools(router.listTabs()[0]?.tabId ?? 0),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_CAPABILITY",
      });
    });

    it("openExtension rejects a browser that is not the tab's browser", async () => {
      const { router, launched } = lifecycle();
      await router.launchBrowser(request({ brand: "chromium" }));
      await router.launchBrowser(request({ brand: "edge" }));
      for (const backend of launched) backend.extensions = extOps(backend, extensionInfo("a")).ops;
      at(launched, 0).addTab();
      const tab = router.listTabs()[0]?.tabId ?? 0;
      const args = { extensionId: "a".repeat(32), kind: "popup" as const, tabId: tab };
      await expect(
        extensionsOf(router).openExtension({ ...args, browser: "edge-1" }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(
        extensionsOf(router).openExtension({ ...args, browser: "chromium-1" }),
      ).resolves.toBeGreaterThan(0);
    });

    it("openExtension needs browser when two browsers have extensions and works when only one does", async () => {
      const { router, launched } = lifecycle();
      await router.launchBrowser(request({ brand: "chromium" }));
      const first = extOps(at(launched, 0), extensionInfo("a"));
      at(launched, 0).extensions = first.ops;
      const args = { extensionId: "a".repeat(32), kind: "options" as const };
      await expect(extensionsOf(router).openExtension(args)).resolves.toBeGreaterThan(0);
      expect(first.calls).toHaveLength(1);

      await router.launchBrowser(request({ brand: "edge" }));
      const second = extOps(at(launched, 1), extensionInfo("b"));
      at(launched, 1).extensions = second.ops;
      await expect(extensionsOf(router).openExtension(args)).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        hint: expect.stringContaining("edge-1") as string,
      });
      await extensionsOf(router).openExtension({ ...args, browser: "edge-1" });
      expect(second.calls).toHaveLength(1);
    });
  });
});
