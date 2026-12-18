import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserUseError } from "@browser-use/protocol";
import type { BrowserContext } from "playwright-core";
import type { ExtensionOps } from "../src/daemon/backend";
import type { BrowserCdp } from "../src/daemon/browser-cdp";
import type { LoadedExtension } from "../src/extensions/store";
import {
  LaunchBackend,
  type LaunchBackendDeps,
  type SurfaceInit,
} from "../src/daemon/launch-backend";

class FakeSession extends EventEmitter {
  readonly commands: { method: string; params: Record<string, unknown> }[] = [];

  send(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.commands.push({ method, params });
    return Promise.resolve({ ok: true });
  }

  detach(): Promise<void> {
    return Promise.resolve();
  }
}

class FakePage extends EventEmitter {
  currentUrl = "about:blank";
  closed = false;

  url(): string {
    return this.currentUrl;
  }

  title(): Promise<string> {
    return Promise.resolve("Test page");
  }

  goto(url: string): Promise<void> {
    this.currentUrl = url;
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closed = true;
    this.emit("close");
    return Promise.resolve();
  }

  isClosed(): boolean {
    return this.closed;
  }
}

class FakeContext extends EventEmitter {
  readonly openedPages = [new FakePage()];
  readonly sessions = new Map<FakePage, FakeSession>();
  closed = false;

  pages(): FakePage[] {
    return this.openedPages.filter((page) => !page.closed);
  }

  newPage(): Promise<FakePage> {
    const page = new FakePage();
    this.openedPages.push(page);
    this.emit("page", page);
    return Promise.resolve(page);
  }

  newCDPSession(page: FakePage): Promise<FakeSession> {
    const session = new FakeSession();
    this.sessions.set(page, session);
    return Promise.resolve(session);
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

function pageAt(context: FakeContext, index: number): FakePage {
  const page = context.openedPages[index];
  if (!page) throw new Error(`Missing fake page at index ${index}`);
  return page;
}

describe("LaunchBackend", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function createFixture(
    profile: "default" | "guest" = "default",
    extra: Partial<Parameters<typeof LaunchBackend.create>[0]> = {},
    extraDeps: Partial<LaunchBackendDeps> = {},
  ) {
    const home = await mkdtemp(join(tmpdir(), "bu-launch-test-"));
    tempDirs.push(home);
    const context = new FakeContext();
    const launchCalls: {
      profileDir: string;
      options: Parameters<LaunchBackendDeps["launchPersistentContext"]>[1];
    }[] = [];
    const launchPersistentContext: LaunchBackendDeps["launchPersistentContext"] = (
      profileDir,
      options,
    ) => {
      launchCalls.push({ profileDir, options });
      return Promise.resolve(context as unknown as BrowserContext);
    };
    const backend = await LaunchBackend.create(
      {
        profile,
        profileDir: join(home, "profile"),
        executablePath: "/usr/bin/chromium",
        downloadDir: join(home, "downloads"),
        ...extra,
      },
      {
        discoverBrowser: () =>
          Promise.resolve({
            executablePath: "/usr/bin/chromium",
            browserName: "Chromium",
          }),
        launchPersistentContext,
        makeGuestProfileDir: () => Promise.resolve(join(home, "guest-session")),
        verifyGuestProfile: () => Promise.resolve(true),
        ...extraDeps,
      },
    );
    return { backend, context, launchCalls, home };
  }

  it("uses the browser option instead of discovering", async () => {
    let discovered = 0;
    const { backend, launchCalls } = await createFixture(
      "default",
      { browser: { executablePath: "/opt/brave", browserName: "Brave" } },
      {
        discoverBrowser: () => {
          discovered += 1;
          return Promise.resolve({ executablePath: "/usr/bin/chromium", browserName: "Chromium" });
        },
      },
    );
    expect(discovered).toBe(0);
    expect(launchCalls[0]?.options).toMatchObject({ executablePath: "/opt/brave" });
    expect(backend.browserName).toBe("Brave");
    await backend.close();
  });

  it("onDisconnected fires once when the context closes, and not again on close()", async () => {
    const { backend, context } = await createFixture();
    const calls: string[] = [];
    backend.onDisconnected((): void => {
      calls.push("gone");
    });
    context.emit("close");
    await backend.close();
    expect(calls).toEqual(["gone"]);
  });

  it("onDisconnected fires when close() is called first", async () => {
    const { backend } = await createFixture();
    let calls = 0;
    backend.onDisconnected((): void => {
      calls += 1;
    });
    await backend.close();
    await backend.close();
    expect(calls).toBe(1);
  });

  it("unsubscribing stops the onDisconnected callback", async () => {
    const { backend, context } = await createFixture();
    let calls = 0;
    const off = backend.onDisconnected((): void => {
      calls += 1;
    });
    off();
    context.emit("close");
    expect(calls).toBe(0);
    await backend.close();
  });

  it("launches headless over a pipe without a debugging TCP port", async () => {
    const { backend, launchCalls } = await createFixture();
    const options = launchCalls[0]?.options;

    expect(options).toMatchObject({
      executablePath: "/usr/bin/chromium",
      headless: true,
    });
    expect(options?.args?.join(" ")).not.toContain("--remote-debugging-port");
    await backend.close();
  });

  it("opens, lists, commands, subscribes to events, and closes daemon-local tabs", async () => {
    const { backend, context } = await createFixture();
    const changes: number[][] = [];
    backend.onTabsChanged((tabs) => changes.push(tabs.map((tab) => tab.tabId)));

    const tabId = await backend.openTab("https://example.com/");
    expect(backend.listTabs()).toHaveLength(2);
    expect(backend.listTabs().find((tab) => tab.tabId === tabId)?.url).toBe("https://example.com/");
    await expect(
      backend.sendCommand(tabId, "Runtime.evaluate", { expression: "1 + 1" }, 1000),
    ).resolves.toEqual({ ok: true });

    const events: unknown[] = [];
    const unsubscribe = backend.subscribe(tabId, (method, params) => {
      events.push({ method, params });
    });
    const session = context.sessions.get(pageAt(context, 1));
    if (!session) throw new Error("Expected the tab to have a CDP session");
    session.emit("event", {
      method: "Page.loadEventFired",
      params: { timestamp: 1 },
    });
    expect(events).toEqual([{ method: "Page.loadEventFired", params: { timestamp: 1 } }]);
    unsubscribe();

    await backend.closeTab(tabId);
    expect(backend.listTabs()).toHaveLength(1);
    expect(changes.at(-1)).toEqual([1]);
    await backend.close();
  });

  it("uses a separate disposable profile for guest mode", async () => {
    const { backend, launchCalls } = await createFixture("guest");
    const profileDir = launchCalls[0]?.profileDir;
    const options = launchCalls[0]?.options;

    expect(profileDir).toContain("guest-session");
    expect(profileDir).not.toContain("/profile");
    expect(options?.args).toContain("--guest");
    await backend.close();
  });

  it("turns unsupported guest launch failures into an actionable capability error", async () => {
    const home = await mkdtemp(join(tmpdir(), "bu-guest-test-"));
    tempDirs.push(home);
    const removeGuestProfileDir = vi.fn(() => Promise.resolve());

    await expect(
      LaunchBackend.create(
        {
          profile: "guest",
          profileDir: join(home, "profile"),
          executablePath: "/usr/bin/chromium",
          downloadDir: join(home, "downloads"),
        },
        {
          discoverBrowser: () =>
            Promise.resolve({
              executablePath: "/usr/bin/chromium",
              browserName: "Chromium",
            }),
          launchPersistentContext: () => Promise.reject(new Error("Guest sessions are disabled")),
          makeGuestProfileDir: () => Promise.resolve(join(home, "guest-session")),
          removeGuestProfileDir,
          verifyGuestProfile: () => Promise.resolve(true),
        },
      ),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
      hint: expect.stringMatching(/supports guest mode/i) as string,
    });
    expect(removeGuestProfileDir).toHaveBeenCalledWith(join(home, "guest-session"));
  });

  it("rejects a browser that ignores the guest flag and closes the launched process", async () => {
    const home = await mkdtemp(join(tmpdir(), "bu-guest-verify-"));
    tempDirs.push(home);
    const context = new FakeContext();
    const removeGuestProfileDir = vi.fn(() => Promise.resolve());
    const launchPersistentContext: LaunchBackendDeps["launchPersistentContext"] = () =>
      Promise.resolve(context as unknown as BrowserContext);

    await expect(
      LaunchBackend.create(
        {
          profile: "guest",
          profileDir: join(home, "profile"),
          executablePath: "/usr/bin/chromium",
          downloadDir: join(home, "downloads"),
        },
        {
          discoverBrowser: () =>
            Promise.resolve({ executablePath: "/usr/bin/chromium", browserName: "Chromium" }),
          launchPersistentContext,
          makeGuestProfileDir: () => Promise.resolve(join(home, "guest-session")),
          removeGuestProfileDir,
          verifyGuestProfile: () => Promise.resolve(false),
        },
      ),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
      hint: expect.stringMatching(/BROWSER_USE_PROFILE=default.*guest mode/i) as string,
    });
    expect(context.closed).toBe(true);
    expect(removeGuestProfileDir).toHaveBeenCalledWith(join(home, "guest-session"));
  });

  it("refuses a symlink at the persistent profile path before launching Chromium", async () => {
    const home = await mkdtemp(join(tmpdir(), "bu-profile-link-"));
    tempDirs.push(home);
    const target = join(home, "target");
    const profileDir = join(home, "profile");
    await mkdir(target);
    await symlink(target, profileDir);
    const launchPersistentContext = vi.fn<LaunchBackendDeps["launchPersistentContext"]>();

    await expect(
      LaunchBackend.create(
        {
          profile: "default",
          profileDir,
          executablePath: "/usr/bin/chromium",
          downloadDir: join(home, "downloads"),
        },
        {
          discoverBrowser: () =>
            Promise.resolve({ executablePath: "/usr/bin/chromium", browserName: "Chromium" }),
          launchPersistentContext,
        },
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(launchPersistentContext).not.toHaveBeenCalled();
  });

  it("reports local file access and exposes download changes", async () => {
    const { backend, context, home } = await createFixture();
    expect(await backend.isFileAccessAllowed()).toBe(true);

    const downloads: unknown[] = [];
    backend.onDownloadsChanged((items) => downloads.push(items));
    pageAt(context, 0).emit("download", {
      suggestedFilename: () => "report.txt",
      url: () => "https://example.com/report.txt",
      failure: () => Promise.resolve(null),
      path: () => Promise.resolve("/tmp/report.txt"),
      createReadStream: () => undefined,
      saveAs: () => Promise.resolve(),
      cancel: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      page: () => pageAt(context, 0),
    });

    expect(downloads).toHaveLength(1);
    await vi.waitFor(() => {
      expect(backend.listDownloads()[0]?.filename).toBe(join(home, "downloads", "1-report.txt"));
    });
    await backend.close();
  });

  it("tracks a JavaScript dialog, reports it in tab state, and blocks other commands", async () => {
    const { backend, context } = await createFixture();
    const tabId = backend.listTabs()[0]?.tabId;
    if (tabId === undefined) throw new Error("Expected an attached tab");
    const session = context.sessions.get(pageAt(context, 0));
    if (!session) throw new Error("Expected the tab to have a CDP session");
    session.emit("event", {
      method: "Page.javascriptDialogOpening",
      params: {
        type: "alert",
        message: "hello from headless",
        url: "https://example.com/",
      },
    });

    expect(backend.listTabs()[0]?.pendingDialog).toMatchObject({
      type: "alert",
      message: "hello from headless",
    });
    await expect(
      backend.sendCommand(tabId, "Runtime.evaluate", { expression: "1" }, 1000),
    ).rejects.toMatchObject({ code: "DIALOG_OPEN" });
    await backend.close();
  });

  it("keeps Playwright from auto-dismissing page dialogs", async () => {
    const { backend, context } = await createFixture();
    expect(pageAt(context, 0).listenerCount("dialog")).toBeGreaterThan(0);
    await backend.close();
  });

  it("closes the owned browser exactly once", async () => {
    const { backend, context } = await createFixture();
    await backend.close();
    await backend.close();
    expect(context.closed).toBe(true);
  });

  it("rejects a pending command when the launched browser exits", async () => {
    const { backend, context } = await createFixture();
    const tabId = backend.listTabs()[0]?.tabId;
    if (tabId === undefined) throw new Error("Expected an attached tab");
    const session = context.sessions.get(pageAt(context, 0));
    if (!session) throw new Error("Expected an attached page session");
    session.send = () => new Promise<never>(() => undefined);
    const pending = backend.sendCommand(tabId, "Runtime.evaluate", { expression: "1" }, 60_000);

    context.emit("close");

    await expect(pending).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
    await backend.close();
  });

  it("rejects pending commands when an individual tab closes", async () => {
    const { backend, context } = await createFixture();
    const tabId = backend.listTabs()[0]?.tabId;
    if (tabId === undefined) throw new Error("Expected an attached tab");
    const session = context.sessions.get(pageAt(context, 0));
    if (!session) throw new Error("Expected an attached page session");
    session.send = () => new Promise<never>(() => undefined);
    const pending = backend.sendCommand(tabId, "Runtime.evaluate", { expression: "1" }, 60_000);

    await backend.closeTab(tabId);

    await expect(pending).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
    await backend.close();
  });

  describe("surfaces", () => {
    function makeSurface(overrides: Partial<SurfaceInit> = {}) {
      const session = new FakeSession();
      const closed: number[] = [];
      const init: SurfaceInit = {
        kind: "extension_page",
        session,
        extensionId: "abcdefghijklmnopabcdefghijklmnop",
        url: () => "chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html",
        title: () => "Ext page",
        close: () => {
          closed.push(1);
          return Promise.resolve();
        },
        ...overrides,
      };
      return { init, session, closed };
    }

    it("lists a registered surface with kind, extensionId and parentTabId, and leaves pages untouched", async () => {
      const { backend } = await createFixture();
      const pageTab = backend.listTabs()[0];
      if (!pageTab) throw new Error("Expected a page tab");
      const { init } = makeSurface({ kind: "devtools_panel", parentTabId: pageTab.tabId });
      const surfaceId = backend.registerSurface(init);

      const tabs = backend.listTabs();
      expect(tabs.find((tab) => tab.tabId === surfaceId)).toEqual({
        tabId: surfaceId,
        url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html",
        title: "Ext page",
        kind: "devtools_panel",
        extensionId: "abcdefghijklmnopabcdefghijklmnop",
        parentTabId: pageTab.tabId,
      });
      const page = tabs.find((tab) => tab.tabId === pageTab.tabId);
      expect(Object.keys(page ?? {}).sort()).toEqual(["tabId", "title", "url"]);
      await backend.close();
    });

    it("omits extensionId and parentTabId when the surface has none", async () => {
      const { backend } = await createFixture();
      const { init } = makeSurface();
      delete (init as { extensionId?: string }).extensionId;
      const id = backend.registerSurface(init);
      expect(backend.listTabs().find((tab) => tab.tabId === id)).toEqual({
        tabId: id,
        url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html",
        title: "Ext page",
        kind: "extension_page",
      });
      await backend.close();
    });

    it("notifies tab listeners when a surface is registered and unregistered", async () => {
      const { backend } = await createFixture();
      const counts: number[] = [];
      const removed: number[] = [];
      backend.onTabsChanged((tabs) => counts.push(tabs.length));
      backend.onTabRemoved((id) => removed.push(id));
      const { init, session } = makeSurface();
      const id = backend.registerSurface(init);
      await backend.unregisterSurface(id);
      expect(counts).toEqual([2, 1]);
      expect(removed).toEqual([id]);
      expect(session.listenerCount("event")).toBe(0);
      await backend.close();
    });

    it("sends commands to the surface session and delivers its events", async () => {
      const { backend } = await createFixture();
      const { init, session } = makeSurface();
      const id = backend.registerSurface(init);
      await expect(
        backend.sendCommand(id, "Runtime.evaluate", { expression: "1" }, 1000),
      ).resolves.toEqual({
        ok: true,
      });
      expect(session.commands).toEqual([
        { method: "Runtime.evaluate", params: { expression: "1" } },
      ]);
      const seen: string[] = [];
      const stop = backend.subscribe(id, (method) => seen.push(method));
      session.emit("event", { method: "Runtime.consoleAPICalled", params: {} });
      stop();
      session.emit("event", { method: "Runtime.exceptionThrown", params: {} });
      expect(seen).toEqual(["Runtime.consoleAPICalled"]);
      await backend.close();
    });

    it("closing the parent tab removes its surfaces, closes them and rejects in-flight commands", async () => {
      const { backend } = await createFixture();
      const parentId = backend.listTabs()[0]?.tabId;
      if (parentId === undefined) throw new Error("Expected a page tab");
      const { init, session, closed } = makeSurface({ parentTabId: parentId });
      const id = backend.registerSurface(init);
      session.send = () => new Promise<never>(() => undefined);
      const removed: number[] = [];
      backend.onTabRemoved((tabId) => removed.push(tabId));
      const pending = backend.sendCommand(id, "Runtime.evaluate", { expression: "1" }, 60_000);

      await backend.closeTab(parentId);

      await expect(pending).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
      expect(closed).toHaveLength(1);
      expect(backend.listTabs().some((tab) => tab.tabId === id)).toBe(false);
      expect(removed).toContain(id);
      expect(removed).toContain(parentId);
      await expect(backend.sendCommand(id, "Runtime.evaluate", {}, 1000)).rejects.toMatchObject({
        code: "TAB_NOT_CONNECTED",
      });
      await backend.close();
    });

    it("a failing surface close() on parent removal does not stop the cleanup", async () => {
      const { backend } = await createFixture();
      const parentId = backend.listTabs()[0]?.tabId;
      if (parentId === undefined) throw new Error("Expected a page tab");
      const { init } = makeSurface({
        parentTabId: parentId,
        close: () => Promise.reject(new Error("target already gone")),
      });
      const id = backend.registerSurface(init);
      await backend.closeTab(parentId);
      expect(backend.listTabs().some((tab) => tab.tabId === id)).toBe(false);
      await backend.close();
    });

    it("closeTab on a surface calls its close() then unregisters it, leaving the parent open", async () => {
      const { backend } = await createFixture();
      const parentId = backend.listTabs()[0]?.tabId;
      if (parentId === undefined) throw new Error("Expected a page tab");
      const { init, closed } = makeSurface({ parentTabId: parentId });
      const id = backend.registerSurface(init);
      await backend.closeTab(id);
      expect(closed).toHaveLength(1);
      expect(backend.listTabs().map((tab) => tab.tabId)).toEqual([parentId]);
      await backend.close();
    });

    it("refuses to register a surface under a parent that is not a connected tab", async () => {
      const { backend } = await createFixture();
      const { init } = makeSurface({ parentTabId: 999 });
      expect(() => backend.registerSurface(init)).toThrow(/999/);
      await backend.close();
    });

    it("unregisterSurface is a no-op for an unknown id", async () => {
      const { backend } = await createFixture();
      await expect(backend.unregisterSurface(12345)).resolves.toBeUndefined();
      await backend.close();
    });

    it("a closed browser rejects surface commands too", async () => {
      const { backend, context } = await createFixture();
      const { init, session } = makeSurface();
      const id = backend.registerSurface(init);
      session.send = () => new Promise<never>(() => undefined);
      const pending = backend.sendCommand(id, "Runtime.evaluate", {}, 60_000);
      context.emit("close");
      await expect(pending).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
      await backend.close();
    });

    it("a JavaScript dialog on a surface is tracked like on a page", async () => {
      const { backend } = await createFixture();
      const { init, session } = makeSurface();
      const id = backend.registerSurface(init);
      session.emit("event", {
        method: "Page.javascriptDialogOpening",
        params: { type: "alert", message: "hi", url: "chrome-extension://x/p.html" },
      });
      expect(backend.listTabs().find((tab) => tab.tabId === id)?.pendingDialog).toMatchObject({
        type: "alert",
      });
      await expect(backend.sendCommand(id, "Runtime.evaluate", {}, 1000)).rejects.toMatchObject({
        code: "DIALOG_OPEN",
      });
      await backend.close();
    });
  });

  describe("extension capability", () => {
    const ops: ExtensionOps = {
      listExtensions: () => Promise.resolve([]),
      openDevTools: () => Promise.resolve(1),
      openExtension: () => Promise.resolve(1),
    };

    it("is off by default and on once extension operations are installed", async () => {
      const { backend } = await createFixture();
      expect(backend.extensions).toBeUndefined();
      expect(backend.capabilities.extensions).toBe(false);
      backend.setExtensionOps(ops);
      expect(backend.extensions).toBe(ops);
      expect(backend.capabilities.extensions).toBe(true);
      expect(backend.capabilities).toMatchObject({ cdp: true, pointer: true, fileAccess: true });
      await backend.close();
    });
  });

  describe("launch wiring", () => {
    const ext = (name: string): LoadedExtension => ({
      id: "abcdefghijklmnopabcdefghijklmnop",
      name,
      version: "1.0.0",
      dir: `/ext/${name}`,
      grantSiteAccess: false,
    });

    function fakeCdp() {
      const closed: number[] = [];
      const cdp = {
        close: () => {
          closed.push(1);
          return Promise.resolve();
        },
        closed: new Promise<void>(() => undefined),
      } as unknown as BrowserCdp;
      return { cdp, closed };
    }

    const loadOk: LaunchBackendDeps["loadUnpackedExtension"] = () =>
      Promise.resolve("abcdefghijklmnopabcdefghijklmnop");

    it("adds the unsafe-debugging flag, the debugging port and ignoreDefaultArgs only when extensions are enabled", async () => {
      const { cdp } = fakeCdp();
      const { backend, launchCalls } = await createFixture(
        "default",
        { extensions: [ext("one"), ext("two")] },
        { connectBrowserCdp: () => Promise.resolve(cdp), loadUnpackedExtension: loadOk },
      );
      const options = launchCalls[0]?.options;
      expect(options?.ignoreDefaultArgs).toEqual(["--disable-extensions"]);
      expect(options?.args).toEqual([
        "--enable-unsafe-extension-debugging",
        "--remote-debugging-port=0",
        "--window-size=1600,1000",
      ]);
      expect(JSON.stringify(options)).not.toContain("load-extension");
      expect(JSON.stringify(options)).not.toContain("disable-extensions-except");
      expect(backend.loadedExtensions.map((item) => item.name)).toEqual(["one", "two"]);
      await backend.close();
    });

    it("loads each extension once, in order, before connecting the debugging client", async () => {
      const { cdp } = fakeCdp();
      const order: string[] = [];
      const { backend } = await createFixture(
        "default",
        { extensions: [ext("one"), ext("two")] },
        {
          loadUnpackedExtension: (_context, dir) => {
            order.push(`load:${dir}`);
            return loadOk(_context, dir);
          },
          connectBrowserCdp: () => {
            order.push("connect");
            return Promise.resolve(cdp);
          },
        },
      );
      expect(order).toEqual(["load:/ext/one", "load:/ext/two", "connect"]);
      await backend.close();
    });

    it("loads an extension whose directory contains a comma", async () => {
      const { cdp } = fakeCdp();
      const dirs: string[] = [];
      const { backend } = await createFixture(
        "default",
        { extensions: [{ ...ext("one"), dir: "/ext/a,b" }] },
        {
          loadUnpackedExtension: (context, dir) => {
            dirs.push(dir);
            return loadOk(context, dir);
          },
          connectBrowserCdp: () => Promise.resolve(cdp),
        },
      );
      expect(dirs).toEqual(["/ext/a,b"]);
      await backend.close();
    });

    it("fails the launch and closes the browser when an extension cannot be loaded", async () => {
      let connected = 0;
      const context = new FakeContext();
      const home = await mkdtemp(join(tmpdir(), "bu-launch-loadfail-"));
      tempDirs.push(home);
      const loaded: string[] = [];
      await expect(
        LaunchBackend.create(
          {
            profile: "default",
            profileDir: join(home, "profile"),
            executablePath: "/usr/bin/chromium",
            downloadDir: join(home, "downloads"),
            extensions: [ext("one"), ext("two")],
          },
          {
            discoverBrowser: () =>
              Promise.resolve({ executablePath: "/usr/bin/chromium", browserName: "Chromium" }),
            launchPersistentContext: () => Promise.resolve(context as unknown as BrowserContext),
            loadUnpackedExtension: (loadContext, dir) => {
              if (dir === "/ext/two") {
                return Promise.reject(new BrowserUseError("INTERNAL", "refused"));
              }
              loaded.push(dir);
              return loadOk(loadContext, dir);
            },
            connectBrowserCdp: () => {
              connected += 1;
              return Promise.reject(new Error("must not connect"));
            },
          },
        ),
      ).rejects.toMatchObject({ code: "INTERNAL" });
      expect(loaded).toEqual(["/ext/one"]);
      expect(context.closed).toBe(true);
      expect(connected).toBe(0);
    });

    it("fails the launch when the browser assigns a different id", async () => {
      const context = new FakeContext();
      const home = await mkdtemp(join(tmpdir(), "bu-launch-idmismatch-"));
      tempDirs.push(home);
      await expect(
        LaunchBackend.create(
          {
            profile: "default",
            profileDir: join(home, "profile"),
            executablePath: "/usr/bin/chromium",
            downloadDir: join(home, "downloads"),
            extensions: [ext("one")],
          },
          {
            discoverBrowser: () =>
              Promise.resolve({ executablePath: "/usr/bin/chromium", browserName: "Chromium" }),
            launchPersistentContext: () => Promise.resolve(context as unknown as BrowserContext),
            loadUnpackedExtension: () => Promise.resolve("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"),
            connectBrowserCdp: () => Promise.reject(new Error("must not connect")),
          },
        ),
      ).rejects.toMatchObject({
        code: "INTERNAL",
        message: expect.stringMatching(
          /"one".*zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz.*abcdefghijklmnopabcdefghijklmnop/,
        ) as string,
      });
      expect(context.closed).toBe(true);
    });

    it("without extensions the launch options are exactly the defaults", async () => {
      let connected = 0;
      let loads = 0;
      const { backend, launchCalls } = await createFixture(
        "default",
        { extensions: [] },
        {
          loadUnpackedExtension: () => {
            loads += 1;
            return Promise.reject(new Error("must not load"));
          },
          connectBrowserCdp: () => {
            connected += 1;
            return Promise.reject(new Error("must not connect"));
          },
        },
      );
      const options = launchCalls[0]?.options;
      expect(options?.args).toEqual([]);
      expect(options).not.toHaveProperty("ignoreDefaultArgs");
      expect(JSON.stringify(options)).not.toContain("remote-debugging-port");
      expect(JSON.stringify(options)).not.toContain("load-extension");
      expect(connected).toBe(0);
      expect(loads).toBe(0);
      expect(backend.cdp).toBeUndefined();
      expect(backend.loadedExtensions).toEqual([]);
      expect(backend.capabilities.extensions).toBe(false);
      await backend.close();
    });

    it("passes headless through, defaulting to true", async () => {
      const visible = await createFixture("default", { headless: false });
      expect(visible.launchCalls[0]?.options?.headless).toBe(false);
      await visible.backend.close();
      const hidden = await createFixture("default", { headless: true });
      expect(hidden.launchCalls[0]?.options?.headless).toBe(true);
      await hidden.backend.close();
    });

    it("connects the raw browser client once, exposes it and closes it with the backend", async () => {
      const { cdp, closed } = fakeCdp();
      const profiles: string[] = [];
      const { backend, home } = await createFixture(
        "default",
        { extensions: [ext("one")] },
        {
          loadUnpackedExtension: loadOk,
          connectBrowserCdp: (profileDir) => {
            profiles.push(profileDir);
            return Promise.resolve(cdp);
          },
        },
      );
      expect(profiles).toEqual([join(home, "profile")]);
      expect(backend.cdp).toBe(cdp);
      await backend.close();
      await backend.close();
      expect(closed).toHaveLength(1);
    });

    it("never gives extension arguments to a guest profile, even when extensions are passed", async () => {
      const { backend, launchCalls } = await createFixture(
        "guest",
        { extensions: [ext("one")] },
        { connectBrowserCdp: () => Promise.reject(new Error("must not connect")) },
      );
      expect(launchCalls[0]?.options?.args).toEqual(["--guest"]);
      expect(launchCalls[0]?.options).not.toHaveProperty("ignoreDefaultArgs");
      expect(backend.loadedExtensions).toEqual([]);
      expect(backend.cdp).toBeUndefined();
      await backend.close();
    });

    it("sets the DevTools dock preference and clears a stale DevToolsActivePort before launching", async () => {
      const { cdp } = fakeCdp();
      const home = await mkdtemp(join(tmpdir(), "bu-launch-stale-"));
      tempDirs.push(home);
      const profileDir = join(home, "profile");
      await mkdir(profileDir, { recursive: true });
      await writeFile(join(profileDir, "DevToolsActivePort"), "1\n/devtools/browser/stale\n");
      let portAtLaunch: string | undefined = "unset";
      const context = new FakeContext();
      const backend = await LaunchBackend.create(
        {
          profile: "default",
          profileDir,
          executablePath: "/usr/bin/chromium",
          downloadDir: join(home, "downloads"),
          extensions: [ext("one")],
        },
        {
          discoverBrowser: () =>
            Promise.resolve({ executablePath: "/usr/bin/chromium", browserName: "Chromium" }),
          launchPersistentContext: async () => {
            portAtLaunch = await readFile(join(profileDir, "DevToolsActivePort"), "utf8").catch(
              () => undefined,
            );
            return context as unknown as BrowserContext;
          },
          loadUnpackedExtension: loadOk,
          connectBrowserCdp: () => Promise.resolve(cdp),
        },
      );
      expect(portAtLaunch).toBeUndefined();
      const prefs = JSON.parse(
        await readFile(join(profileDir, "Default", "Preferences"), "utf8"),
      ) as unknown;
      expect(prefs).toEqual({ devtools: { preferences: { currentDockState: '"bottom"' } } });
      await backend.close();
    });

    it("does not touch the profile preferences when no extension is enabled", async () => {
      const { backend, home } = await createFixture("default", { extensions: [] });
      await expect(
        readFile(join(home, "profile", "Default", "Preferences"), "utf8"),
      ).rejects.toThrow();
      await backend.close();
    });

    it("fails start-up with a clear error and closes the browser when the debugging endpoint is unreachable", async () => {
      const home = await mkdtemp(join(tmpdir(), "bu-launch-fail-"));
      tempDirs.push(home);
      const context = new FakeContext();
      await expect(
        LaunchBackend.create(
          {
            profile: "default",
            profileDir: join(home, "profile"),
            executablePath: "/usr/bin/chromium",
            downloadDir: join(home, "downloads"),
            extensions: [ext("one")],
          },
          {
            discoverBrowser: () =>
              Promise.resolve({ executablePath: "/usr/bin/chromium", browserName: "Chromium" }),
            launchPersistentContext: () => Promise.resolve(context as unknown as BrowserContext),
            loadUnpackedExtension: loadOk,
            connectBrowserCdp: () => Promise.reject(new Error("no endpoint")),
          },
        ),
      ).rejects.toMatchObject({
        message: expect.stringContaining("extension") as string,
        hint: expect.stringContaining("extensions disable") as string,
      });
      expect(context.closed).toBe(true);
    });
  });
});
