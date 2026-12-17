import type { BrowserBrand } from "@browser-use/protocol";
import { describe, expect, it } from "vitest";
import { resolvePaths } from "../src/config";
import type { LaunchBackendOptions } from "../src/daemon/launch-backend";
import type { DiscoveredBrowser } from "../src/daemon/browser-discovery";
import {
  createBrowserCatalog,
  createBrowserLauncher,
  hasDisplay,
} from "../src/daemon/browser-launcher";
import { FakeBrowser } from "./helpers/fake-browser";

const chromium: DiscoveredBrowser = {
  executablePath: "/usr/bin/chromium",
  browserName: "Chromium",
};
const edge: DiscoveredBrowser = {
  executablePath: "/usr/bin/microsoft-edge",
  browserName: "Microsoft Edge",
};

describe("hasDisplay", () => {
  it("is false on linux with neither variable set, true with either, and true on darwin", () => {
    expect(hasDisplay("linux", {})).toBe(false);
    expect(hasDisplay("linux", { DISPLAY: "", WAYLAND_DISPLAY: "" })).toBe(false);
    expect(hasDisplay("linux", { DISPLAY: ":0" })).toBe(true);
    expect(hasDisplay("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(hasDisplay("darwin", {})).toBe(true);
    expect(hasDisplay("win32", {})).toBe(true);
  });
});

describe("createBrowserCatalog", () => {
  it("maps discovered browsers to brand and name", async () => {
    const catalog = createBrowserCatalog({
      discoverAll: () => Promise.resolve([chromium, edge]),
      discoverDefault: () => Promise.resolve(chromium),
    });
    await expect(catalog.installed()).resolves.toEqual([
      { brand: "chromium", name: "Chromium" },
      { brand: "edge", name: "Microsoft Edge" },
    ]);
    await expect(catalog.find("edge")).resolves.toEqual(edge);
    await expect(catalog.find("brave")).resolves.toBeUndefined();
  });

  it("defaultBrand is the brand of the default browser, and undefined when discovery throws", async () => {
    const found = createBrowserCatalog({
      discoverAll: () => Promise.resolve([chromium]),
      discoverDefault: () => Promise.resolve(chromium),
    });
    await expect(found.defaultBrand()).resolves.toBe("chromium");
    const none = createBrowserCatalog({
      discoverAll: () => Promise.resolve([]),
      discoverDefault: () => Promise.reject(new Error("none")),
    });
    await expect(none.defaultBrand()).resolves.toBeUndefined();
  });
});

describe("createBrowserLauncher", () => {
  const paths = resolvePaths({ BROWSER_USE_HOME: "/tmp/bu-h" }, "linux");
  const catalog = createBrowserCatalog({
    discoverAll: () => Promise.resolve([chromium, edge]),
    discoverDefault: () => Promise.resolve(chromium),
  });

  function launcher(env: NodeJS.ProcessEnv = { DISPLAY: ":0" }) {
    const calls: LaunchBackendOptions[] = [];
    const ensured: string[] = [];
    const extensionsAsked: string[] = [];
    const launch = createBrowserLauncher({
      paths,
      catalog,
      platform: "linux",
      env,
      ensureDirectory: (path) => {
        ensured.push(path);
        return Promise.resolve();
      },
      loadExtensions: (profile) => {
        extensionsAsked.push(profile);
        return Promise.resolve([]);
      },
      create: (options) => {
        calls.push(options);
        return Promise.resolve(new FakeBrowser("headless", "Whatever"));
      },
    });
    return { launch, calls, extensionsAsked, ensured };
  }

  it("passes the discovered browser, headless flag, profile and extensions to create", async () => {
    const { launch, calls, extensionsAsked } = launcher();
    const brand: BrowserBrand = "edge";
    const result = await launch({ brand, headless: false, profile: "guest" });
    expect(calls[0]).toMatchObject({
      browser: edge,
      headless: false,
      profile: "guest",
      extensions: [],
    });
    expect(calls[0]?.downloadDir).toMatch(/^\/tmp\/bu-h\/downloads\/[0-9a-f-]{8,}$/);
    expect(extensionsAsked).toEqual(["guest"]);
    expect(result).toMatchObject({ brand: "edge", name: "Microsoft Edge" });
  });

  it("uses <home>/profile for the default brand and <home>/profiles/<brand> for another", async () => {
    const { launch, calls } = launcher();
    await launch({ brand: "chromium", headless: true, profile: "default" });
    await launch({ brand: "edge", headless: true, profile: "default" });
    expect(calls.map((call) => call.profileDir)).toEqual([
      "/tmp/bu-h/profile",
      "/tmp/bu-h/profiles/edge",
    ]);
  });

  it("creates the parent of the profile directory before launching, guest or not", async () => {
    const { launch, ensured } = launcher();
    await launch({ brand: "edge", headless: true, profile: "default" });
    await launch({ brand: "chromium", headless: true, profile: "default" });
    await launch({ brand: "edge", headless: true, profile: "guest" });
    expect(ensured).toEqual(["/tmp/bu-h/profiles", "/tmp/bu-h", "/tmp/bu-h/profiles"]);
  });

  it("gives every launch its own download directory so file names cannot collide", async () => {
    const { launch, calls } = launcher();
    await launch({ brand: "chromium", headless: true, profile: "default" });
    await launch({ brand: "edge", headless: true, profile: "guest" });
    expect(calls[0]?.downloadDir).not.toBe(calls[1]?.downloadDir);
  });

  it("builds paths for the requested platform, not the host's", async () => {
    const calls: LaunchBackendOptions[] = [];
    const launch = createBrowserLauncher({
      paths: resolvePaths({ BROWSER_USE_HOME: "C:\\bu" }, "win32"),
      catalog,
      platform: "win32",
      env: {},
      ensureDirectory: () => Promise.resolve(),
      loadExtensions: () => Promise.resolve([]),
      create: (options) => {
        calls.push(options);
        return Promise.resolve(new FakeBrowser("headless", "Whatever"));
      },
    });
    await launch({ brand: "edge", headless: true, profile: "default" });
    expect(calls[0]?.profileDir).toBe("C:\\bu\\profiles\\edge");
    expect(calls[0]?.downloadDir.startsWith("C:\\bu\\downloads\\")).toBe(true);
  });

  it("rejects a headed launch without a display before calling create", async () => {
    const { launch, calls } = launcher({});
    await expect(
      launch({ brand: "chromium", headless: false, profile: "default" }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
      hint: expect.stringContaining("DISPLAY") as string,
    });
    expect(calls).toEqual([]);
    await expect(
      launch({ brand: "chromium", headless: true, profile: "default" }),
    ).resolves.toBeDefined();
  });
});
