import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectedTab } from "@browser-use/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { BrowserCdp } from "../src/daemon/browser-cdp";
import {
  ExtensionSurfaces,
  type SurfaceHost,
  safeExtensionPath,
} from "../src/daemon/extension-surfaces";
import type { LoadedExtension } from "../src/extensions/store";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const ID = "abcdefghijklmnopabcdefghijklmnop";

async function extensionWith(manifest: Record<string, unknown>, grant = false) {
  const dir = await mkdtemp(join(tmpdir(), "bu-surfaces-"));
  tempDirs.push(dir);
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({ manifest_version: 3, name: "Thing", version: "2.0.0", ...manifest }),
  );
  const extension: LoadedExtension = {
    id: ID,
    name: "Thing",
    version: "2.0.0",
    dir,
    grantSiteAccess: grant,
  };
  return extension;
}

function makeHost(tabs: ConnectedTab[] = []) {
  const opened: { url: string; extensionId: string; fresh?: boolean }[] = [];
  const host: SurfaceHost = {
    listTabs: () => tabs,
    sendCommand: () => Promise.reject(new Error("unexpected sendCommand")),
    registerSurface: () => {
      throw new Error("unexpected registerSurface");
    },
    unregisterSurface: () => Promise.resolve(),
    closeTab: () => Promise.resolve(),
    activate: () => Promise.resolve(),
    openExtensionPage: (url, extensionId, options) => {
      opened.push({
        url,
        extensionId,
        ...(options?.fresh === undefined ? {} : { fresh: options.fresh }),
      });
      return Promise.resolve(7);
    },
  };
  return { host, opened };
}

const cdp = {
  send: () => Promise.reject(new Error("unexpected cdp call")),
  onTargetEvent: () => () => undefined,
} as unknown as BrowserCdp;

describe("safeExtensionPath", () => {
  it("accepts ordinary relative paths, with optional query and hash", () => {
    for (const path of [
      "panel.html",
      "pages/a.html",
      "a b.html".replace(" ", "%20"),
      "p.html?x=1#top",
    ]) {
      expect(safeExtensionPath(path)).toBe(path);
    }
  });

  it("rejects missing, absolute, traversing, encoded-traversing and odd paths", () => {
    for (const path of [
      undefined,
      "",
      "/abs.html",
      "../x.html",
      "a/../../x.html",
      "a/./b.html",
      "%2e%2e/x.html",
      "%2E%2E%2Fx.html",
      "a\\b.html",
      "a%5Cb.html",
      "https://evil.example/x.html",
      "C:/x.html",
      "x\u0000.html",
      "x%00.html",
      "bad%zz.html",
      `${"a".repeat(600)}.html`,
    ]) {
      expect(() => safeExtensionPath(path), String(path)).toThrow(
        expect.objectContaining({ code: "INVALID_ARGUMENT" }) as Error,
      );
    }
  });
});

describe("ExtensionSurfaces (no browser)", () => {
  it("describes what each extension offers from its manifest", async () => {
    const full = await extensionWith({
      action: { default_popup: "p.html" },
      options_ui: { page: "o.html" },
      devtools_page: "d.html",
    });
    const bare = { ...(await extensionWith({})), id: "p".repeat(32), grantSiteAccess: true };
    const surfaces = new ExtensionSurfaces({
      backend: makeHost().host,
      cdp,
      extensions: [full, bare],
    });
    expect(await surfaces.listExtensions()).toEqual([
      {
        id: ID,
        name: "Thing",
        version: "2.0.0",
        hasPopup: true,
        hasOptionsPage: true,
        hasDevtoolsPage: true,
        siteAccessGranted: false,
      },
      {
        id: "p".repeat(32),
        name: "Thing",
        version: "2.0.0",
        hasPopup: false,
        hasOptionsPage: false,
        hasDevtoolsPage: false,
        siteAccessGranted: true,
      },
    ]);
  });

  it("still lists an extension whose manifest has become unreadable", async () => {
    const extension = await extensionWith({});
    await rm(join(extension.dir, "manifest.json"));
    const surfaces = new ExtensionSurfaces({
      backend: makeHost().host,
      cdp,
      extensions: [extension],
    });
    expect(await surfaces.listExtensions()).toMatchObject([
      { id: ID, hasPopup: false, hasOptionsPage: false, hasDevtoolsPage: false },
    ]);
  });

  it("opens the options page and explicit pages through the host", async () => {
    const extension = await extensionWith({ options_page: "options.html" });
    const { host, opened } = makeHost();
    const surfaces = new ExtensionSurfaces({ backend: host, cdp, extensions: [extension] });
    expect(await surfaces.openExtension({ extensionId: ID, kind: "options" })).toBe(7);
    expect(await surfaces.openExtension({ extensionId: ID, kind: "page", path: "x/y.html" })).toBe(
      7,
    );
    expect(opened.map((entry) => entry.url)).toEqual([
      `chrome-extension://${ID}/options.html`,
      `chrome-extension://${ID}/x/y.html`,
    ]);
  });

  it("rejects an unknown extension, a missing options page or popup, and an unsafe page path", async () => {
    const extension = await extensionWith({});
    const { host, opened } = makeHost();
    const surfaces = new ExtensionSurfaces({ backend: host, cdp, extensions: [extension] });
    await expect(
      surfaces.openExtension({ extensionId: "p".repeat(32), kind: "options" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      surfaces.openExtension({ extensionId: ID, kind: "options" }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("options") as string,
    });
    await expect(surfaces.openExtension({ extensionId: ID, kind: "popup" })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("popup") as string,
    });
    await expect(
      surfaces.openExtension({ extensionId: ID, kind: "page", path: "../../etc/passwd" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(opened).toEqual([]);
  });

  it("refuses DevTools for a tab that does not exist or is itself a surface", async () => {
    const extension = await extensionWith({ devtools_page: "d.html" });
    const { host } = makeHost([
      { tabId: 1, url: "https://a/", title: "A" },
      { tabId: 2, url: "chrome-extension://x/p.html", title: "P", kind: "extension_page" },
    ]);
    const surfaces = new ExtensionSurfaces({ backend: host, cdp, extensions: [extension] });
    await expect(surfaces.openDevTools(9)).rejects.toMatchObject({ code: "TAB_NOT_CONNECTED" });
    await expect(surfaces.openDevTools(2)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("never reaches the browser when validation fails", async () => {
    const extension = await extensionWith({ devtools_page: "d.html" });
    let calls = 0;
    const counting = {
      send: () => {
        calls += 1;
        return Promise.reject(new Error("no"));
      },
      onTargetEvent: () => () => undefined,
    } as unknown as BrowserCdp;
    const { host } = makeHost([{ tabId: 2, url: "x", title: "x", kind: "devtools_panel" }]);
    const surfaces = new ExtensionSurfaces({
      backend: host,
      cdp: counting,
      extensions: [extension],
    });
    await surfaces.openDevTools(2).catch(() => undefined);
    await surfaces
      .openExtension({ extensionId: "p".repeat(32), kind: "options" })
      .catch(() => undefined);
    expect(calls).toBe(0);
  });
});
