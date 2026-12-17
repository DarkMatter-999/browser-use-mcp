import type { ConnectedTab, DownloadInfo } from "@browser-use/protocol";
import { describe, expect, it } from "vitest";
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
