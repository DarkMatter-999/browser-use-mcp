import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserConfig } from "../src/config";
import type { BrowserBackend } from "../src/daemon/backend";
import { ExtensionStore } from "../src/extensions/store";
import { loadLaunchExtensions, primaryBrowser } from "../src/daemon/run-daemon";
import { initializeBrowserBackend, type BridgeLifecycle } from "../src/daemon/select-backend";

function backend(
  kind: "extension" | "headless",
  close = vi.fn(() => Promise.resolve()),
): BrowserBackend {
  return {
    kind,
    capabilities: {
      cdp: true,
      downloads: true,
      dialogs: true,
      fileAccess: true,
      pointer: true,
      extensions: false,
    },
    isConnected: () => true,
    listTabs: () => [],
    listDownloads: () => [],
    openTab: () => Promise.resolve(1),
    closeTab: () => Promise.resolve(),
    isFileAccessAllowed: () => Promise.resolve(true),
    sendCommand: () => Promise.resolve(null),
    subscribe: () => () => undefined,
    onTabsChanged: () => () => undefined,
    onTabRemoved: () => () => undefined,
    onDownloadsChanged: () => () => undefined,
    close,
  };
}

function makeBridge(ready: boolean, calls: string[]): BridgeLifecycle {
  const listeners = new Set<() => void>();
  return {
    peer: ready ? {} : undefined,
    on: (_event, listener) => {
      listeners.add(listener);
    },
    off: (_event, listener) => {
      listeners.delete(listener);
    },
    start() {
      calls.push("bridge-start");
      return Promise.resolve();
    },
    close() {
      calls.push("bridge-close");
      return Promise.resolve();
    },
  };
}

const config = (mode: BrowserConfig["mode"]): BrowserConfig => ({ mode, profile: "default" });

describe("initializeBrowserBackend", () => {
  it("does not start an extension bridge in explicit headless mode", async () => {
    const calls: string[] = [];
    const selected = await initializeBrowserBackend(config("headless"), {
      createBridge: () => {
        calls.push("create-bridge");
        return makeBridge(false, calls);
      },
      createExtensionBackend: () => backend("extension"),
      createLaunchBackend: () => {
        calls.push("launch");
        return Promise.resolve(backend("headless"));
      },
    });

    expect(calls).toEqual(["launch"]);
    expect(selected.backend.kind).toBe("headless");
    await selected.close();
  });

  it("starts the extension bridge and selects a ready extension before returning", async () => {
    const calls: string[] = [];
    const selected = await initializeBrowserBackend(config("auto"), {
      createBridge: () => makeBridge(true, calls),
      createExtensionBackend: () => {
        calls.push("extension-backend");
        return backend("extension");
      },
      createLaunchBackend: () => Promise.resolve(backend("headless")),
    });

    expect(calls).toEqual(["bridge-start", "extension-backend"]);
    expect(selected.backend.kind).toBe("extension");
    await selected.close();
    expect(calls.at(-1)).toBe("bridge-close");
  });

  it("closes the unused extension bridge after auto falls back to headless", async () => {
    const calls: string[] = [];
    const closeBrowser = vi.fn(() => Promise.resolve());
    const selected = await initializeBrowserBackend(config("auto"), {
      createBridge: () => makeBridge(false, calls),
      autoTimeoutMs: 1,
      waitForExtension: () => Promise.resolve(false),
      createExtensionBackend: () => backend("extension"),
      createLaunchBackend: () => {
        calls.push("launch");
        return Promise.resolve(backend("headless", closeBrowser));
      },
    });

    expect(calls).toEqual(["bridge-start", "bridge-close", "launch"]);
    expect(selected.fallbackReason).toMatch(/extension.*unavailable.*startup/i);
    await selected.close();
    expect(closeBrowser).toHaveBeenCalledOnce();
  });
});

describe("loadLaunchExtensions", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function storeWith(names: string[]) {
    const root = await mkdtemp(join(tmpdir(), "bu-rundaemon-"));
    tempDirs.push(root);
    const dir = join(root, "extensions");
    const store = new ExtensionStore(dir);
    for (const name of names) {
      const source = join(root, `src-${name}`);
      await mkdir(source);
      await writeFile(
        join(source, "manifest.json"),
        JSON.stringify({ manifest_version: 3, name, version: "1.0.0" }),
      );
      await store.add({
        source: { kind: "directory", path: source },
        name,
        grantSiteAccess: false,
      });
    }
    return { dir, store };
  }

  const logs = () => {
    const lines: string[] = [];
    const record = (message: string): Promise<void> => {
      lines.push(message);
      return Promise.resolve();
    };
    return { lines, log: { info: record, error: record } };
  };

  it("passes only enabled extensions for the default profile", async () => {
    const { dir, store } = await storeWith(["one", "two"]);
    await store.setEnabled("two", false);
    const { log } = logs();
    const loaded = await loadLaunchExtensions(dir, "default", log);
    expect(loaded.map((item) => item.name)).toEqual(["one"]);
    expect(loaded[0]?.dir).toBe(join(dir, "one"));
  });

  it("passes none when everything is disabled or nothing is installed", async () => {
    const { dir, store } = await storeWith(["one"]);
    await store.setEnabled("one", false);
    const { log } = logs();
    expect(await loadLaunchExtensions(dir, "default", log)).toEqual([]);
    expect(await loadLaunchExtensions(join(dir, "missing"), "default", log)).toEqual([]);
  });

  it("ignores extensions for the guest profile and says so in the log", async () => {
    const { dir } = await storeWith(["one"]);
    const { log, lines } = logs();
    expect(await loadLaunchExtensions(dir, "guest", log)).toEqual([]);
    expect(lines.join("\n")).toContain("extensions ignored: guest profile");
  });

  it("does not warn for guest when no extension is enabled", async () => {
    const { dir } = await storeWith([]);
    const { log, lines } = logs();
    expect(await loadLaunchExtensions(dir, "guest", log)).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("logs and starts without extensions when the index is unreadable instead of crashing the daemon", async () => {
    const { dir } = await storeWith(["one"]);
    await writeFile(join(dir, "extensions.json"), "{broken");
    const { log, lines } = logs();
    expect(await loadLaunchExtensions(dir, "default", log)).toEqual([]);
    expect(lines.join("\n")).toContain("extensions.json");
  });
});

describe("primaryBrowser", () => {
  const named = (kind: "extension" | "headless", browserName?: string): BrowserBackend => ({
    ...backend(kind),
    ...(browserName === undefined ? {} : { browserName }),
  });

  it("is the live browser for an extension backend", () => {
    const extension = named("extension");
    expect(primaryBrowser(extension, config("extension"))).toEqual({
      browserId: "live",
      kind: "live",
      backend: extension,
    });
  });

  it("is <brand>-1 with the configured headless flag and profile for a launch backend", () => {
    const launched = named("headless", "Microsoft Edge");
    expect(primaryBrowser(launched, { mode: "headless", profile: "guest" })).toEqual({
      browserId: "edge-1",
      kind: "launched",
      brand: "edge",
      headless: true,
      profile: "guest",
      backend: launched,
    });
    expect(
      primaryBrowser(launched, { mode: "headless", profile: "default", headless: false }),
    ).toMatchObject({ headless: false });
  });

  it("falls back to custom for an unknown browser name", () => {
    expect(
      primaryBrowser(named("headless", "configured browser"), config("headless")),
    ).toMatchObject({
      browserId: "custom-1",
      brand: "custom",
    });
  });
});
