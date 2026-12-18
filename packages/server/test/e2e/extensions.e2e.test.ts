import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LaunchBackend } from "../../src/daemon/launch-backend";
import { ExtensionStore } from "../../src/extensions/store";
import { chromeBin, type FixtureServer, here, poll, startFixtureServer, tempDir } from "./harness";

const chromiumAvailable = existsSync(chromeBin);
if (!chromiumAvailable) {
  process.stderr.write(`Skipping extension E2E: no Chromium at ${chromeBin} (set CHROME_BIN).\n`);
}

interface AxNode {
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
}

describe.skipIf(!chromiumAvailable)("extension control (launch mode)", () => {
  let fixture: FixtureServer | undefined;
  let home = "";
  let backend: LaunchBackend | undefined;
  let extensionId = "";
  let pageTab = 0;

  function launched(): LaunchBackend {
    if (!backend) throw new Error("backend not started");
    return backend;
  }

  function ops() {
    const extensions = launched().extensions;
    if (!extensions) throw new Error("extension operations are not available");
    return extensions;
  }

  async function send(tabId: number, method: string, params: Record<string, unknown> = {}) {
    return (await launched().sendCommand(tabId, method, params as never, 20_000)) as Record<
      string,
      unknown
    >;
  }

  async function evaluate(tabId: number, expression: string): Promise<unknown> {
    const result = (await send(tabId, "Runtime.evaluate", {
      expression,
      returnByValue: true,
    })) as { result: { value: unknown } };
    return result.result.value;
  }

  async function axNode(tabId: number, role: string, name?: string): Promise<AxNode> {
    const tree = (await send(tabId, "Accessibility.getFullAXTree")) as { nodes: AxNode[] };
    const node = tree.nodes.find(
      (candidate) =>
        candidate.role?.value === role && (name === undefined || candidate.name?.value === name),
    );
    if (!node) throw new Error(`No ${role} "${name ?? ""}" in the accessibility tree`);
    return node;
  }

  async function clickCount(tabId: number): Promise<void> {
    const button = await axNode(tabId, "button", "Count");
    const box = (await send(tabId, "DOM.getBoxModel", {
      backendNodeId: button.backendDOMNodeId,
    })) as { model: { content: number[] } };
    const [x1, y1, , , x2, y2] = box.model.content;
    const x = ((x1 ?? 0) + (x2 ?? 0)) / 2;
    const y = ((y1 ?? 0) + (y2 ?? 0)) / 2;
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send(tabId, "Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    }
  }

  async function exercise(tabId: number, heading: string): Promise<void> {
    expect((await axNode(tabId, "heading")).name?.value).toBe(heading);
    expect(await evaluate(tabId, "document.getElementById('out').textContent")).toBe("0");
    await clickCount(tabId);
    await poll(
      async () =>
        (await evaluate(tabId, "document.getElementById('out').textContent")) === "1"
          ? true
          : undefined,
      { what: "the counter to read 1" },
    );
    const field = await axNode(tabId, "textbox");
    await send(tabId, "DOM.focus", { backendNodeId: field.backendDOMNodeId });
    await send(tabId, "Input.insertText", { text: "hello" });
    expect(await evaluate(tabId, "document.getElementById('name').value")).toBe("hello");
  }

  beforeAll(async () => {
    fixture = await startFixtureServer();
    home = await tempDir("bu-ext-e2e-");
    const store = new ExtensionStore(join(home, "extensions"));
    await store.add({
      source: { kind: "directory", path: join(here, "fixture-extension") },
      grantSiteAccess: false,
    });
    const first = await store.loaded();
    const second = await store.loaded();
    expect(first[0]?.id).toBe(second[0]?.id);
    backend = await LaunchBackend.create({
      profile: "default",
      profileDir: join(home, "profile"),
      downloadDir: join(home, "downloads"),
      executablePath: chromeBin,
      headless: true,
      extensions: first,
    });
    extensionId = first[0]?.id ?? "";
    pageTab = await backend.openTab(`${fixture.origin}/index.html`);
  });

  afterAll(async () => {
    await backend?.close();
    await fixture?.close();
  });

  it("reports the extension capability and lists the loaded extension with a stable id", async () => {
    expect(launched().capabilities.extensions).toBe(true);
    const list = await ops().listExtensions();
    expect(list).toEqual([
      {
        id: extensionId,
        name: "BU Fixture",
        version: "1.0.0",
        hasPopup: true,
        hasOptionsPage: true,
        hasDevtoolsPage: true,
        siteAccessGranted: false,
      },
    ]);
  });

  describe("DevTools panel", () => {
    let panelTab = 0;

    it("opens the panel as a tab with kind, parent and extension id", async () => {
      panelTab = await ops().openDevTools(pageTab, "BU Fixture Panel");
      const entry = launched()
        .listTabs()
        .find((tab) => tab.tabId === panelTab);
      expect(entry).toMatchObject({
        kind: "devtools_panel",
        parentTabId: pageTab,
        extensionId,
      });
      expect(entry?.url).toBe(`chrome-extension://${extensionId}/panel.html`);
    });

    it("can be read, clicked and typed into like any page", async () => {
      await exercise(panelTab, "Fixture panel");
    });

    it("can be screenshotted through the parent DevTools session", async () => {
      const shot = (await send(panelTab, "Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      const bytes = Buffer.from(shot.data, "base64");
      expect(bytes.subarray(1, 4).toString("latin1")).toBe("PNG");
      expect(bytes.length).toBeGreaterThan(500);
    });

    it("returns the same surface when asked again for the same panel", async () => {
      expect(await ops().openDevTools(pageTab, "bu fixture panel")).toBe(panelTab);
      const panels = launched()
        .listTabs()
        .filter((tab) => tab.kind === "devtools_panel" && tab.extensionId === extensionId);
      expect(panels).toHaveLength(1);
    });

    it("opens the DevTools window itself when no panel is named, once per tab", async () => {
      const windowTab = await ops().openDevTools(pageTab);
      expect(windowTab).not.toBe(panelTab);
      expect(await ops().openDevTools(pageTab)).toBe(windowTab);
      expect(
        launched()
          .listTabs()
          .find((tab) => tab.tabId === windowTab),
      ).toMatchObject({
        kind: "devtools_panel",
        parentTabId: pageTab,
      });
      expect(
        launched()
          .listTabs()
          .find((tab) => tab.tabId === windowTab)?.extensionId,
      ).toBe(undefined);
    });

    it("rejects an unknown panel, listing the panels that exist", async () => {
      await expect(ops().openDevTools(pageTab, "No Such Panel")).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
        message: expect.stringContaining("BU Fixture Panel") as string,
      });
    });

    it("rejects a tab that is not a controlled page", async () => {
      await expect(ops().openDevTools(98765)).rejects.toMatchObject({ code: "TAB_NOT_CONNECTED" });
      await expect(ops().openDevTools(panelTab)).rejects.toMatchObject({
        code: "INVALID_ARGUMENT",
      });
    });

    it("disappears with its parent tab", async () => {
      const other = await launched().openTab(`${fixture?.origin ?? ""}/index.html`);
      const otherPanel = await ops().openDevTools(other, "BU Fixture Panel");
      expect(
        launched()
          .listTabs()
          .some((tab) => tab.tabId === otherPanel),
      ).toBe(true);
      await launched().closeTab(other);
      expect(
        launched()
          .listTabs()
          .some((tab) => tab.tabId === otherPanel),
      ).toBe(false);
      expect(
        launched()
          .listTabs()
          .some((tab) => tab.parentTabId === other),
      ).toBe(false);
    });
  });

  describe("options page", () => {
    it("opens as an extension page that can be read, clicked and typed into", async () => {
      const optionsTab = await ops().openExtension({ extensionId, kind: "options" });
      const entry = launched()
        .listTabs()
        .find((tab) => tab.tabId === optionsTab);
      expect(entry).toMatchObject({ kind: "extension_page", extensionId });
      expect(entry?.url).toBe(`chrome-extension://${extensionId}/options.html`);
      await exercise(optionsTab, "Fixture options");
      expect(await ops().openExtension({ extensionId, kind: "options" })).toBe(optionsTab);
    });

    it("opens an explicit extension page by path", async () => {
      const tab = await ops().openExtension({ extensionId, kind: "page", path: "panel.html" });
      expect(
        launched()
          .listTabs()
          .find((entry) => entry.tabId === tab)?.url,
      ).toBe(`chrome-extension://${extensionId}/panel.html`);
      await launched().closeTab(tab);
    });
  });

  describe("popup", () => {
    it("opens as a surface that can be read, clicked and typed into, then goes away when closed", async () => {
      const popupTab = await ops().openExtension({ extensionId, kind: "popup", tabId: pageTab });
      const entry = launched()
        .listTabs()
        .find((tab) => tab.tabId === popupTab);
      expect(entry).toMatchObject({ kind: "extension_popup", extensionId, parentTabId: pageTab });
      expect(entry?.url).toBe(`chrome-extension://${extensionId}/popup.html`);
      // The popup is one tab, not also a plain page entry that the pointer overlay could touch.
      expect(
        launched()
          .listTabs()
          .filter((tab) => tab.url === `chrome-extension://${extensionId}/popup.html`),
      ).toHaveLength(1);
      await exercise(popupTab, "Fixture popup");
      await launched().closeTab(popupTab);
      expect(
        launched()
          .listTabs()
          .some((tab) => tab.tabId === popupTab),
      ).toBe(false);
    });
  });

  describe("popup edge cases", () => {
    it("wakes a stopped service worker before opening the popup", async () => {
      const host = launched();
      const cdp = host.cdp;
      if (!cdp) throw new Error("expected a raw browser client");
      const workers = async (): Promise<string[]> =>
        ((await cdp.send("Target.getTargets")).targetInfos as { type: string; targetId: string }[])
          .filter((target) => target.type === "service_worker")
          .map((target) => target.targetId);
      for (const targetId of await workers()) await cdp.send("Target.closeTarget", { targetId });
      await poll(async () => ((await workers()).length === 0 ? true : undefined), {
        what: "the service worker to stop",
      });
      const before = host.listTabs().length;
      const popupTab = await ops().openExtension({ extensionId, kind: "popup", tabId: pageTab });
      expect(host.listTabs().find((tab) => tab.tabId === popupTab)?.kind).toBe("extension_popup");
      // The wake-up page is gone again: only the popup was added.
      expect(host.listTabs()).toHaveLength(before + 1);
      await exercise(popupTab, "Fixture popup");
      await host.closeTab(popupTab);
    });

    it("drops a popup that the browser closes behind our back", async () => {
      const host = launched();
      const popupTab = await ops().openExtension({ extensionId, kind: "popup", tabId: pageTab });
      const { targetInfo } = (await send(popupTab, "Target.getTargetInfo")) as {
        targetInfo: { targetId: string };
      };
      await host.cdp?.send("Target.closeTarget", { targetId: targetInfo.targetId });
      await poll(
        () =>
          Promise.resolve(host.listTabs().some((tab) => tab.tabId === popupTab) ? undefined : true),
        { what: "the popup surface to disappear" },
      );
    });

    it("reopens DevTools after its window was closed behind our back", async () => {
      const host = launched();
      const windowTab = await ops().openDevTools(pageTab);
      const { targetInfo } = (await send(windowTab, "Target.getTargetInfo")) as {
        targetInfo: { targetId: string };
      };
      await host.cdp?.send("Target.closeTarget", { targetId: targetInfo.targetId });
      await poll(
        () =>
          Promise.resolve(
            host.listTabs().some((tab) => tab.tabId === windowTab) ? undefined : true,
          ),
        { what: "the DevTools surface to disappear" },
      );
      expect(
        host.listTabs().some((tab) => tab.parentTabId === pageTab && tab.kind === "devtools_panel"),
      ).toBe(false);
      const again = await ops().openDevTools(pageTab, "BU Fixture Panel");
      expect(again).not.toBe(windowTab);
      await exercise(again, "Fixture panel");
    });
  });

  describe("errors", () => {
    it("rejects an unknown extension id and unsafe paths", async () => {
      const unknown = "p".repeat(32);
      await expect(
        ops().openExtension({ extensionId: unknown, kind: "options" }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      for (const path of [undefined, "../x.html", "/abs.html", "a/../../b.html", "x\\y.html"]) {
        await expect(
          ops().openExtension({
            extensionId,
            kind: "page",
            ...(path === undefined ? {} : { path }),
          }),
        ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      await expect(
        ops().openExtension({ extensionId, kind: "page", path: "missing.html" }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });
  });
});

describe.skipIf(!chromiumAvailable)("extension loading (launch mode)", () => {
  it("loads an extension whose directory path contains a comma", async () => {
    // The old --load-extension flag took a comma-separated list, so such a path could not be loaded.
    const home = await tempDir("bu-ext,e2e-");
    let backend: LaunchBackend | undefined;
    try {
      const store = new ExtensionStore(join(home, "extensions"));
      await store.add({
        source: { kind: "directory", path: join(here, "fixture-extension") },
        grantSiteAccess: false,
      });
      const loaded = await store.loaded();
      expect(loaded[0]?.dir).toContain(",");
      backend = await LaunchBackend.create({
        profile: "default",
        profileDir: join(home, "profile"),
        downloadDir: join(home, "downloads"),
        executablePath: chromeBin,
        headless: true,
        extensions: loaded,
      });
      const list = await backend.extensions?.listExtensions();
      expect(list?.map((extension) => extension.name)).toEqual(["BU Fixture"]);
    } finally {
      await backend?.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
