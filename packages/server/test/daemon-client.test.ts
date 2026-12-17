import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client/daemon-client";
import { StubManager, startInProcessDaemon } from "./helpers/in-process-daemon";

type Daemon = Awaited<ReturnType<typeof startInProcessDaemon>>;
let daemon: Daemon | undefined;
let client: DaemonClient | undefined;
afterEach(async () => {
  client?.close();
  client = undefined;
  await daemon?.stop();
  daemon = undefined;
});

async function connect(clientVersion = "1.0.0") {
  daemon = await startInProcessDaemon("1.0.0");
  client = await DaemonClient.connect({
    paths: daemon.paths,
    clientVersion,
    entryScript: "unused",
    autostart: false,
  });
  return { daemon, client };
}

describe("DaemonClient", () => {
  it("fails fast without autostart when no daemon is listening", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { resolvePaths } = await import("../src/config");
    const paths = resolvePaths({ BROWSER_USE_HOME: await mkdtemp(join(tmpdir(), "bu-")) });
    await expect(
      DaemonClient.connect({ paths, clientVersion: "1", entryScript: "x", autostart: false }),
    ).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
  });

  it("allows headless startup time for the daemon to launch its browser", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { resolvePaths } = await import("../src/config");
    const paths = resolvePaths({ BROWSER_USE_HOME: await mkdtemp(join(tmpdir(), "bu-startup-")) });
    let started: Daemon | undefined;
    const browserConfig = { mode: "headless" as const, profile: "default" as const };
    const spawnDaemon = vi.fn(() => {
      setTimeout(() => {
        void startInProcessDaemon("1.0.0", {
          paths,
          backendKind: "headless",
          browserConfig,
        }).then((value) => {
          started = value;
        });
      }, 5100);
    });
    try {
      client = await DaemonClient.connect({
        paths,
        clientVersion: "1.0.0",
        entryScript: "unused",
        spawnDaemon,
        browserConfig,
      });
      expect(await client.status()).toMatchObject({ mode: "headless" });
      expect(spawnDaemon).toHaveBeenCalledOnce();
    } finally {
      client?.close();
      client = undefined;
      await started?.stop();
      await rm(paths.home, { recursive: true, force: true });
    }
  }, 15_000);

  it("surfaces a configuration mismatch returned during the hello handshake", async () => {
    daemon = await startInProcessDaemon();
    await expect(
      DaemonClient.connect({
        paths: daemon.paths,
        clientVersion: "1.0.0",
        entryScript: "unused",
        autostart: false,
        browserConfig: { mode: "headless", profile: "guest" },
      }),
    ).rejects.toMatchObject({ code: "CONFIG_MISMATCH" });
  });

  it("rejects a legacy daemon acknowledgment for explicit headless settings", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { resolvePaths } = await import("../src/config");
    const paths = resolvePaths({ BROWSER_USE_HOME: await mkdtemp(join(tmpdir(), "bu-legacy-")) });
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", () => {
        socket.write(
          `${JSON.stringify({ type: "helloAck", protocolVersion: 1, daemonVersion: "0.0.0" })}\n`,
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.ipcEndpoint, resolve));
    try {
      await expect(
        DaemonClient.connect({
          paths,
          clientVersion: "1.0.0",
          entryScript: "unused",
          autostart: false,
          browserConfig: { mode: "headless", profile: "default" },
        }),
      ).rejects.toMatchObject({ code: "CONFIG_MISMATCH" });
    } finally {
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
      await rm(paths.home, { recursive: true, force: true });
    }
  });

  it("rejects a legacy daemon acknowledgment for a different executable path", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { resolvePaths } = await import("../src/config");
    const paths = resolvePaths({
      BROWSER_USE_HOME: await mkdtemp(join(tmpdir(), "bu-path-legacy-")),
    });
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", () => {
        socket.write(
          `${JSON.stringify({ type: "helloAck", protocolVersion: 1, daemonVersion: "0.0.0" })}\n`,
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.ipcEndpoint, resolve));
    try {
      await expect(
        DaemonClient.connect({
          paths,
          clientVersion: "0.0.0",
          entryScript: "unused",
          autostart: false,
          browserConfig: {
            mode: "extension",
            profile: "default",
            executablePath: "/opt/browser/chromium",
          },
        }),
      ).rejects.toMatchObject({ code: "CONFIG_MISMATCH" });
    } finally {
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
      await rm(paths.home, { recursive: true, force: true });
    }
  });

  it("keeps listTabs fresh from pushed state and exposes status", async () => {
    const { daemon, client } = await connect();
    daemon.backend.tabs = [{ tabId: 4, url: "https://a/", title: "A" }];
    daemon.backend.emitTabs();
    await new Promise((r) => setTimeout(r, 50));
    expect(client.listTabs().map((t) => t.tabId)).toEqual([4]);
    expect(await client.status()).toMatchObject({ extensionConnected: true });
  });

  it("round-trips sendCommand and propagates typed errors", async () => {
    const { daemon, client } = await connect();
    expect(await client.sendCommand(1, "Runtime.evaluate", { expression: "1" })).toEqual({
      echoed: "Runtime.evaluate",
    });
    const { BrowserUseError } = await import("@browser-use/protocol");
    daemon.backend.sendCommand = () =>
      Promise.reject(new BrowserUseError("STALE_REF", "stale", { hint: "snapshot again" }));
    await expect(client.sendCommand(1, "DOM.getBoxModel", {})).rejects.toMatchObject({
      code: "STALE_REF",
      hint: "snapshot again",
    });
  });

  it("delivers subscribed events and removal notifications", async () => {
    const { daemon, client } = await connect();
    const seen: string[] = [];
    const removed: number[] = [];
    const stop = client.subscribe(2, (method) => seen.push(method));
    client.onTabRemoved((tabId) => removed.push(tabId));
    await new Promise((r) => setTimeout(r, 50));
    daemon.backend.emitEvent(2, "Page.loadEventFired", {});
    for (const l of daemon.backend.removedListeners) l(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(["Page.loadEventFired"]);
    expect(removed).toEqual([2]);
    stop();
  });

  it("restarts an older daemon once when the client is newer", async () => {
    daemon = await startInProcessDaemon("1.0.0", { closeOnShutdown: true });
    const old = daemon;
    const { paths } = old;
    let replacement: Daemon | undefined;
    const spawnDaemon = vi.fn(() => {
      void startInProcessDaemon("2.0.0", { paths }).then((started) => {
        replacement = started;
      });
    });
    client = await DaemonClient.connect({
      paths,
      clientVersion: "2.0.0",
      entryScript: "x",
      spawnDaemon,
    });
    expect(spawnDaemon).toHaveBeenCalledTimes(1);
    expect(old.shutdowns).toBe(1);
    expect((await client.status()).daemonVersion).toBe("2.0.0");
    client.close();
    client = undefined;
    await replacement?.stop();
  });

  it("re-sends the configured headless settings after a daemon version restart", async () => {
    const browserConfig = { mode: "headless" as const, profile: "guest" as const };
    daemon = await startInProcessDaemon("1.0.0", {
      closeOnShutdown: true,
      backendKind: "headless",
      browserConfig,
    });
    const old = daemon;
    const { paths } = old;
    let replacement: Daemon | undefined;
    const spawnDaemon = vi.fn(() => {
      void startInProcessDaemon("2.0.0", {
        paths,
        closeOnShutdown: true,
        backendKind: "headless",
        browserConfig,
      }).then((started) => {
        replacement = started;
      });
    });

    client = await DaemonClient.connect({
      paths,
      clientVersion: "2.0.0",
      entryScript: "x",
      spawnDaemon,
      browserConfig,
    });

    expect(await client.status()).toMatchObject({
      mode: "headless",
      requestedMode: "headless",
      profile: "guest",
    });
    expect(spawnDaemon).toHaveBeenCalledOnce();
    client.close();
    client = undefined;
    await replacement?.stop();
  });

  it("re-checks the version on reconnect and replaces an older daemon started in the gap", async () => {
    const first = await startInProcessDaemon("2.0.0");
    daemon = first;
    const { paths } = first;
    let replacement: Daemon | undefined;
    const spawnDaemon = vi.fn(() => {
      void startInProcessDaemon("2.0.0", { paths }).then((started) => {
        replacement = started;
      });
    });
    client = await DaemonClient.connect({
      paths,
      clientVersion: "2.0.0",
      entryScript: "x",
      spawnDaemon,
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
    // The 2.0.0 daemon goes away and an older MCP process starts a 1.0.0 one.
    await first.server.close();
    await new Promise((r) => setTimeout(r, 50));
    const stale = await startInProcessDaemon("1.0.0", { paths, closeOnShutdown: true });
    try {
      expect((await client.status()).daemonVersion).toBe("2.0.0");
      expect(stale.shutdowns).toBe(1);
      expect(spawnDaemon).toHaveBeenCalledTimes(1);
    } finally {
      client.close();
      client = undefined;
      await replacement?.stop();
      await stale.stop();
    }
  });

  it("accepts a newer daemon without restarting it", async () => {
    daemon = await startInProcessDaemon("3.0.0");
    const spawnDaemon = vi.fn();
    client = await DaemonClient.connect({
      paths: daemon.paths,
      clientVersion: "1.0.0",
      entryScript: "x",
      spawnDaemon,
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(daemon.shutdowns).toBe(0);
  });

  it("reconnects transparently after the daemon restarts", async () => {
    const first = await startInProcessDaemon("1.0.0");
    daemon = first;
    client = await DaemonClient.connect({
      paths: first.paths,
      clientVersion: "1.0.0",
      entryScript: "x",
      autostart: false,
    });
    await first.server.close();
    await new Promise((r) => setTimeout(r, 50));
    const second = await startInProcessDaemon("1.0.0", { paths: first.paths });
    try {
      second.backend.tabs = [{ tabId: 8, url: "https://b/", title: "B" }];
      expect((await client.status()).extensionConnected).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(client.listTabs().map((t) => t.tabId)).toEqual([8]);
    } finally {
      await second.stop();
    }
  });

  it("rejects pending requests with BRIDGE_DISCONNECTED when the daemon goes away", async () => {
    const { daemon, client } = await connect();
    daemon.backend.sendCommand = () => new Promise(() => undefined);
    const pending = client.sendCommand(1, "Runtime.evaluate", {});
    const failed = expect(pending).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
    await daemon.server.close();
    await failed;
  });

  it("rejects instead of hanging when the socket closes before helloAck", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { resolvePaths } = await import("../src/config");
    const paths = resolvePaths({ BROWSER_USE_HOME: await mkdtemp(join(tmpdir(), "bu-")) });
    const server = net.createServer((socket) => {
      socket.once("data", () => socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(paths.ipcEndpoint, resolve));
    try {
      await expect(
        DaemonClient.connect({ paths, clientVersion: "1", entryScript: "x", autostart: false }),
      ).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
    } finally {
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
  });

  describe("extension control", () => {
    const ID = "abcdefghijklmnopabcdefghijklmnop";

    it("sends the three requests and decodes the answers", async () => {
      const { daemon, client } = await connect();
      const seen: unknown[] = [];
      daemon.backend.extensions = {
        listExtensions: () =>
          Promise.resolve([
            {
              id: ID,
              name: "Thing",
              version: "1.0.0",
              hasPopup: false,
              hasOptionsPage: true,
              hasDevtoolsPage: true,
              siteAccessGranted: true,
            },
          ]),
        openDevTools: (tabId, panel) => {
          seen.push(["devtools", tabId, panel]);
          return Promise.resolve(21);
        },
        openExtension: (args) => {
          seen.push(["open", args]);
          return Promise.resolve(22);
        },
      };
      expect(await client.listExtensions()).toMatchObject([{ id: ID, siteAccessGranted: true }]);
      expect(await client.openDevTools(4, "Panel")).toBe(21);
      expect(await client.openDevTools(4)).toBe(21);
      expect(await client.openExtension({ extensionId: ID, kind: "page", path: "a.html" })).toBe(
        22,
      );
      expect(seen).toEqual([
        ["devtools", 4, "Panel"],
        ["devtools", 4, undefined],
        ["open", { extensionId: ID, kind: "page", path: "a.html" }],
      ]);
    });

    it("surfaces UNSUPPORTED_CAPABILITY from a backend without extension control", async () => {
      const { client } = await connect();
      await expect(client.listExtensions()).rejects.toMatchObject({
        code: "UNSUPPORTED_CAPABILITY",
      });
      await expect(client.openDevTools(1)).rejects.toMatchObject({
        code: "UNSUPPORTED_CAPABILITY",
      });
    });

    it("rejects an invalid answer from the daemon", async () => {
      const { daemon, client } = await connect();
      daemon.backend.extensions = {
        listExtensions: () => Promise.resolve([{ nonsense: true }] as never),
        openDevTools: () => Promise.resolve("x" as never),
        openExtension: () => Promise.resolve(null as never),
      };
      await expect(client.listExtensions()).rejects.toThrow();
      await expect(client.openDevTools(1)).rejects.toMatchObject({ code: "INTERNAL" });
      await expect(
        client.openExtension({ extensionId: ID, kind: "options" }),
      ).rejects.toMatchObject({
        code: "INTERNAL",
      });
    });
  });

  describe("multi-browser", () => {
    async function connectWithManager() {
      const manager = new StubManager();
      daemon = await startInProcessDaemon("1.0.0", { browsers: manager });
      client = await DaemonClient.connect({
        paths: daemon.paths,
        clientVersion: "1.0.0",
        entryScript: "unused",
        autostart: false,
      });
      return { manager, client };
    }

    it("launchBrowser sends the message and parses the reply", async () => {
      const { manager, client } = await connectWithManager();
      const info = await client.launchBrowser({ brand: "chromium", headless: false });
      expect(info).toMatchObject({ browserId: "chromium-1", kind: "launched" });
      expect(manager.calls).toContainEqual([
        "launch",
        { brand: "chromium", headless: false, profile: "default" },
      ]);
    });

    it("lists and closes browsers", async () => {
      const { manager, client } = await connectWithManager();
      expect(await client.listBrowsers()).toMatchObject({ maxLaunched: 4 });
      await client.closeBrowser("chromium-1");
      expect(manager.calls).toContainEqual(["close", "chromium-1"]);
    });

    it("openTab includes browser only when given", async () => {
      const { manager, client } = await connectWithManager();
      expect(await client.openTab("https://a/", "chromium-1")).toBe(55);
      expect(manager.calls).toContainEqual(["openTabIn", "chromium-1", "https://a/"]);
      expect(await client.openTab("https://b/")).toBeTypeOf("number");
      expect(manager.calls.filter((call) => call[0] === "openTabIn")).toHaveLength(1);
    });

    it("rejects an invalid launch reply", async () => {
      const { manager, client } = await connectWithManager();
      manager.launchBrowser = () => Promise.resolve({ nonsense: true } as never);
      await expect(client.launchBrowser({})).rejects.toThrow();
    });
  });
});
