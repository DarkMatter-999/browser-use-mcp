import { stat } from "node:fs/promises";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@browser-use/protocol";
import { startInProcessDaemon, StubManager } from "./helpers/in-process-daemon";

type Daemon = Awaited<ReturnType<typeof startInProcessDaemon>>;
let daemon: Daemon | undefined;
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

function open(endpoint: string) {
  const socket = net.createConnection(endpoint);
  const lines: Record<string, unknown>[] = [];
  let buffer = "";
  const waiters: (() => void)[] = [];
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      lines.push(JSON.parse(buffer.slice(0, index)) as Record<string, unknown>);
      buffer = buffer.slice(index + 1);
      for (const w of waiters.splice(0)) w();
      index = buffer.indexOf("\n");
    }
  });
  socket.on("error", () => undefined);
  const next = async (predicate: (m: Record<string, unknown>) => boolean) => {
    for (;;) {
      const hit = lines.find(predicate);
      if (hit) return hit;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const send = (m: unknown) => socket.write(`${JSON.stringify(m)}\n`);
  return { socket, send, next, lines };
}

describe("IpcServer", () => {
  it.skipIf(process.platform === "win32")("creates the socket with mode 0600", async () => {
    daemon = await startInProcessDaemon();
    expect((await stat(daemon.paths.ipcEndpoint)).mode & 0o777).toBe(0o600);
  });

  it("requires hello first and acks with the daemon version", async () => {
    daemon = await startInProcessDaemon("4.5.6");
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "0.0.1" });
    expect(await c.next((m) => m.type === "helloAck")).toMatchObject({
      daemonVersion: "4.5.6",
      protocolVersion: PROTOCOL_VERSION,
      effectiveBrowserConfig: { mode: "extension", profile: "default" },
    });
    c.socket.destroy();
  });

  it("rejects a client whose requested browser settings differ from the shared daemon", async () => {
    daemon = await startInProcessDaemon();
    const c = open(daemon.paths.ipcEndpoint);
    c.send({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      clientVersion: "0.0.1",
      browserConfig: { mode: "headless", profile: "guest" },
    });

    expect(await c.next((m) => m.type === "helloAck")).toMatchObject({
      error: {
        code: "CONFIG_MISMATCH",
        hint: expect.stringMatching(/stop.*restart.*matching MCP config/i) as string,
      },
    });
    c.socket.destroy();
  });

  it("rejects a client that asks for a visible window from a headless-default daemon", async () => {
    daemon = await startInProcessDaemon();
    const c = open(daemon.paths.ipcEndpoint);
    c.send({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      clientVersion: "0.0.1",
      browserConfig: { mode: "extension", profile: "default", headless: false },
    });

    expect(await c.next((m) => m.type === "helloAck")).toMatchObject({
      error: { code: "CONFIG_MISMATCH" },
    });
    c.socket.destroy();
  });

  it("accepts a client that omits headless against a daemon that omits it", async () => {
    daemon = await startInProcessDaemon();
    const c = open(daemon.paths.ipcEndpoint);
    c.send({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      clientVersion: "0.0.1",
      browserConfig: { mode: "extension", profile: "default" },
    });

    const ack = await c.next((m) => m.type === "helloAck");
    expect(ack).not.toHaveProperty("error");
    expect(ack).toMatchObject({ effectiveBrowserConfig: { mode: "extension" } });
    c.socket.destroy();
  });

  it("reports backend mode and capabilities in status", async () => {
    daemon = await startInProcessDaemon();
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "0.0.1" });
    await c.next((m) => m.type === "helloAck");
    c.send({ type: "status", id: 41 });

    expect(await c.next((m) => m.type === "result" && m.id === 41)).toMatchObject({
      value: {
        mode: "extension",
        requestedMode: "extension",
        profile: "default",
        capabilities: { cdp: true, downloads: true, dialogs: true },
      },
    });
    c.socket.destroy();
  });

  it("reports headless mode as disconnected from the extension", async () => {
    daemon = await startInProcessDaemon("1.0.0", {
      backendKind: "headless",
      browserConfig: { mode: "headless", profile: "guest" },
    });
    const c = open(daemon.paths.ipcEndpoint);
    c.send({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      clientVersion: "1",
      browserConfig: { mode: "headless", profile: "guest" },
    });
    await c.next((m) => m.type === "helloAck");
    c.send({ type: "status", id: 42 });

    expect(await c.next((m) => m.type === "result" && m.id === 42)).toMatchObject({
      value: {
        mode: "headless",
        requestedMode: "headless",
        profile: "guest",
        extensionConnected: false,
      },
    });
    c.socket.destroy();
  });

  it("logs dropped malformed and pre-hello messages without their content", async () => {
    const lines: string[] = [];
    const record = (line: string) => {
      lines.push(line);
      return Promise.resolve();
    };
    daemon = await startInProcessDaemon("1.0.0", { log: { info: record, error: record } });
    const early = open(daemon.paths.ipcEndpoint);
    early.send({ type: "listTabs", id: 1 });
    await new Promise((resolve) => early.socket.once("close", resolve));
    const bad = open(daemon.paths.ipcEndpoint);
    bad.socket.write('{"type":"hello","secret":"s3cr3t-value"\n');
    await new Promise((resolve) => bad.socket.once("close", resolve));
    expect(lines).toEqual([
      "ipc client dropped: listTabs before hello",
      "ipc client dropped: malformed message",
    ]);
  });

  it("drains in-flight requests before answering shutdown and refuses new work meanwhile", async () => {
    daemon = await startInProcessDaemon();
    let finish!: () => void;
    daemon.backend.sendCommand = () =>
      new Promise((resolve) => {
        finish = () => {
          resolve({ done: true });
        };
      });
    const worker = open(daemon.paths.ipcEndpoint);
    worker.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "1" });
    await worker.next((m) => m.type === "helloAck");
    worker.send({
      type: "sendCommand",
      id: 1,
      tabId: 1,
      method: "Runtime.evaluate",
      params: {},
      timeoutMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 30));
    const restarter = open(daemon.paths.ipcEndpoint);
    restarter.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "2" });
    await restarter.next((m) => m.type === "helloAck");
    restarter.send({ type: "shutdown", id: 1 });
    await new Promise((r) => setTimeout(r, 100));
    expect(daemon.shutdowns).toBe(0);
    expect(restarter.lines.some((m) => m.type === "result")).toBe(false);
    worker.send({ type: "listTabs", id: 2 });
    expect(await worker.next((m) => m.id === 2)).toMatchObject({
      type: "failure",
      error: { code: "BRIDGE_DISCONNECTED" },
    });
    finish();
    expect(await worker.next((m) => m.id === 1)).toMatchObject({
      type: "result",
      value: { done: true },
    });
    expect(await restarter.next((m) => m.id === 1)).toMatchObject({ type: "result", value: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(daemon.shutdowns).toBe(1);
    worker.socket.destroy();
    restarter.socket.destroy();
  });

  it("stops waiting for stuck requests after the drain timeout", async () => {
    daemon = await startInProcessDaemon("1.0.0", { drainTimeoutMs: 150 });
    daemon.backend.sendCommand = () => new Promise(() => undefined);
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "1" });
    await c.next((m) => m.type === "helloAck");
    c.send({
      type: "sendCommand",
      id: 1,
      tabId: 1,
      method: "Runtime.evaluate",
      params: {},
      timeoutMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 20));
    const started = Date.now();
    c.send({ type: "shutdown", id: 2 });
    expect(await c.next((m) => m.id === 2)).toMatchObject({ type: "result" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    c.socket.destroy();
  });

  it("closes the connection if a request arrives before hello", async () => {
    daemon = await startInProcessDaemon();
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "listTabs", id: 1 });
    await new Promise((resolve) => c.socket.once("close", resolve));
  });

  it("pushes tabsChanged after hello and whenever the backend reports a change", async () => {
    daemon = await startInProcessDaemon();
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "1" });
    await c.next((m) => m.type === "tabsChanged");
    daemon.backend.tabs = [{ tabId: 3, url: "https://a/", title: "A" }];
    daemon.backend.emitTabs();
    await c.next((m) => m.type === "tabsChanged" && (m.tabs as unknown[]).length === 1);
    c.socket.destroy();
  });

  it("serves status, listTabs, openTab, closeTab and sendCommand", async () => {
    daemon = await startInProcessDaemon();
    daemon.backend.tabs = [{ tabId: 3, url: "https://a/", title: "A" }];
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "1" });
    c.send({ type: "status", id: 1 });
    c.send({ type: "fileAccess", id: 4 });
    c.send({ type: "openTab", id: 2, url: "https://example.com/" });
    c.send({
      type: "sendCommand",
      id: 3,
      tabId: 3,
      method: "Runtime.evaluate",
      params: { expression: "1" },
      timeoutMs: 1000,
    });
    const status = await c.next((m) => m.type === "result" && m.id === 1);
    expect(status.value).toMatchObject({
      mode: "extension",
      extensionConnected: true,
      daemonVersion: "1.0.0",
    });
    expect((await c.next((m) => m.id === 4)).value).toBe(true);
    expect((await c.next((m) => m.id === 2)).value).toBe(77);
    expect((await c.next((m) => m.id === 3)).value).toEqual({ echoed: "Runtime.evaluate" });
    c.socket.destroy();
  });

  it("returns a typed failure for backend errors", async () => {
    daemon = await startInProcessDaemon();
    daemon.backend.sendCommand = async () => {
      const { BrowserUseError } = await import("@browser-use/protocol");
      throw new BrowserUseError("DIALOG_OPEN", "open", { hint: "handle it" });
    };
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "1" });
    c.send({
      type: "sendCommand",
      id: 9,
      tabId: 1,
      method: "Runtime.evaluate",
      params: {},
      timeoutMs: 1000,
    });
    expect(await c.next((m) => m.type === "failure" && m.id === 9)).toMatchObject({
      error: { code: "DIALOG_OPEN", hint: "handle it" },
    });
    c.socket.destroy();
  });

  it("forwards subscribed CDP events and stops after unsubscribe", async () => {
    daemon = await startInProcessDaemon();
    const c = open(daemon.paths.ipcEndpoint);
    const subscriptionId = "11111111-1111-4111-8111-111111111111";
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "1" });
    c.send({ type: "subscribe", subscriptionId, tabId: 3 });
    await c.next((m) => m.type === "helloAck");
    await new Promise((r) => setTimeout(r, 30));
    daemon.backend.emitEvent(3, "Page.loadEventFired", { timestamp: 1 });
    expect(await c.next((m) => m.type === "event")).toMatchObject({
      subscriptionId,
      method: "Page.loadEventFired",
    });
    c.send({ type: "unsubscribe", subscriptionId });
    await new Promise((r) => setTimeout(r, 30));
    const before = c.lines.length;
    daemon.backend.emitEvent(3, "Page.loadEventFired", {});
    await new Promise((r) => setTimeout(r, 30));
    expect(c.lines.length).toBe(before);
    c.socket.destroy();
  });

  it("creates pairing codes, rotates the token, and shuts down on request", async () => {
    daemon = await startInProcessDaemon();
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "1" });
    c.send({ type: "createPairingCode", id: 1 });
    c.send({ type: "resetToken", id: 2 });
    c.send({ type: "shutdown", id: 3 });
    const pair = await c.next((m) => m.id === 1);
    expect((pair.value as { code: string }).code).toMatch(/^[A-Z2-9]{8}$/);
    await c.next((m) => m.id === 2);
    await c.next((m) => m.id === 3);
    // shutdown answers after draining resetToken, then exits on the next turn of the loop.
    await new Promise((resolve) => setImmediate(resolve));
    expect(daemon.rotations).toBe(1);
    expect(daemon.shutdowns).toBe(1);
    c.socket.destroy();
  });

  it("drops a client that sends an oversized line", async () => {
    daemon = await startInProcessDaemon();
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "1" });
    await c.next((m) => m.type === "helloAck");
    c.socket.write("x".repeat(9 * 1024 * 1024));
    await new Promise((resolve) => c.socket.once("close", resolve));
  });

  describe("extension control", () => {
    const ID = "abcdefghijklmnopabcdefghijklmnop";
    const backendOf = () => {
      if (!daemon) throw new Error("daemon not started");
      return daemon.backend;
    };

    async function greeted() {
      daemon = await startInProcessDaemon("1.0.0", { backendKind: "headless" });
      const c = open(daemon.paths.ipcEndpoint);
      c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "0.0.1" });
      await c.next((m) => m.type === "helloAck");
      return c;
    }

    const requests: Record<string, unknown>[] = [
      { type: "listExtensions", id: 1 },
      { type: "openDevTools", id: 2, tabId: 3, panel: "Elements" },
      { type: "openExtension", id: 3, extensionId: ID, kind: "options" },
    ];

    it("answers UNSUPPORTED_CAPABILITY when the backend has no extension control", async () => {
      const c = await greeted();
      for (const request of requests) c.send(request);
      for (const request of requests) {
        expect(await c.next((m) => m.id === request.id)).toMatchObject({
          type: "failure",
          error: {
            code: "UNSUPPORTED_CAPABILITY",
            hint: expect.stringContaining("extensions add") as string,
          },
        });
      }
      c.socket.destroy();
    });

    it("routes the three messages to the backend's extension operations unchanged", async () => {
      const c = await greeted();
      const seen: unknown[] = [];
      backendOf().extensions = {
        listExtensions: () => {
          seen.push(["list"]);
          return Promise.resolve([
            {
              id: ID,
              name: "Thing",
              version: "1.0.0",
              hasPopup: true,
              hasOptionsPage: true,
              hasDevtoolsPage: false,
              siteAccessGranted: false,
            },
          ]);
        },
        openDevTools: (tabId, panel) => {
          seen.push(["devtools", tabId, panel]);
          return Promise.resolve(11);
        },
        openExtension: (args) => {
          seen.push(["open", args]);
          return Promise.resolve(12);
        },
      };
      for (const request of requests) c.send(request);
      expect(await c.next((m) => m.id === 1)).toMatchObject({
        type: "result",
        value: [{ id: ID, name: "Thing" }],
      });
      expect(await c.next((m) => m.id === 2)).toMatchObject({ type: "result", value: 11 });
      expect(await c.next((m) => m.id === 3)).toMatchObject({ type: "result", value: 12 });
      expect(seen).toEqual([
        ["list"],
        ["devtools", 3, "Elements"],
        ["open", { extensionId: ID, kind: "options" }],
      ]);
      c.socket.destroy();
    });

    it("reports a failure thrown by the extension operations", async () => {
      const c = await greeted();
      const { BrowserUseError } = await import("@browser-use/protocol");
      backendOf().extensions = {
        listExtensions: () => Promise.resolve([]),
        openDevTools: () =>
          Promise.reject(new BrowserUseError("INVALID_ARGUMENT", "No such panel")),
        openExtension: () => Promise.resolve(1),
      };
      c.send({ type: "openDevTools", id: 5, tabId: 1, panel: "X" });
      expect(await c.next((m) => m.id === 5)).toMatchObject({
        type: "failure",
        error: { code: "INVALID_ARGUMENT", message: "No such panel" },
      });
      c.socket.destroy();
    });

    it("drops a client that sends a malformed extension message", async () => {
      const c = await greeted();
      c.send({ type: "openExtension", id: 1, extensionId: "bad", kind: "popup" });
      await new Promise<void>((resolve) => {
        c.socket.once("close", () => {
          resolve();
        });
      });
    });
  });
});

describe("IpcServer multi-browser", () => {
  async function greeted(options: Parameters<typeof startInProcessDaemon>[1] = {}) {
    daemon = await startInProcessDaemon("1.0.0", options);
    const c = open(daemon.paths.ipcEndpoint);
    c.send({ type: "hello", protocolVersion: PROTOCOL_VERSION, clientVersion: "0.0.1" });
    await c.next((m) => m.type === "helloAck");
    return c;
  }

  it("status includes browsers from the manager", async () => {
    const c = await greeted({ browsers: new StubManager() });
    c.send({ type: "status", id: 1 });
    const status = await c.next((m) => m.id === 1);
    expect(status.value).toMatchObject({ browsers: [{ browserId: "live" }] });
    c.socket.destroy();
  });

  it("status has an empty browsers list without a manager", async () => {
    const c = await greeted();
    c.send({ type: "status", id: 1 });
    expect((await c.next((m) => m.id === 1)).value).toMatchObject({ browsers: [] });
    c.socket.destroy();
  });

  it("openTab forwards browser to openTabIn and omits it otherwise", async () => {
    const manager = new StubManager();
    const c = await greeted({ browsers: manager });
    c.send({ type: "openTab", id: 1, url: "https://a/", browser: "chromium-1" });
    c.send({ type: "openTab", id: 2, url: "https://b/" });
    expect((await c.next((m) => m.id === 1)).value).toBe(55);
    expect((await c.next((m) => m.id === 2)).value).toBe(77);
    expect(manager.calls).toEqual([["openTabIn", "chromium-1", "https://a/"]]);
    c.socket.destroy();
  });

  it("launchBrowser applies headless true and the default profile", async () => {
    const manager = new StubManager();
    const c = await greeted({ browsers: manager });
    c.send({ type: "launchBrowser", id: 1 });
    c.send({ type: "launchBrowser", id: 2, brand: "edge", headless: false, profile: "guest" });
    expect(await c.next((m) => m.id === 1)).toMatchObject({
      value: { browserId: "chromium-1" },
    });
    await c.next((m) => m.id === 2);
    expect(manager.calls).toEqual([
      ["launch", { headless: true, profile: "default" }],
      ["launch", { brand: "edge", headless: false, profile: "guest" }],
    ]);
    c.socket.destroy();
  });

  it("routes listBrowsers and closeBrowser to the manager", async () => {
    const manager = new StubManager();
    const c = await greeted({ browsers: manager });
    c.send({ type: "listBrowsers", id: 1 });
    c.send({ type: "closeBrowser", id: 2, browserId: "chromium-1" });
    expect(await c.next((m) => m.id === 1)).toMatchObject({ value: { maxLaunched: 4 } });
    expect(await c.next((m) => m.id === 2)).toMatchObject({ type: "result", value: true });
    expect(manager.calls).toEqual([["list"], ["close", "chromium-1"]]);
    c.socket.destroy();
  });

  it("browser messages fail INTERNAL without a manager", async () => {
    const c = await greeted();
    c.send({ type: "listBrowsers", id: 1 });
    c.send({ type: "openTab", id: 2, url: "https://a/", browser: "x-1" });
    expect(await c.next((m) => m.id === 1)).toMatchObject({
      type: "failure",
      error: { code: "INTERNAL" },
    });
    expect(await c.next((m) => m.id === 2)).toMatchObject({
      type: "failure",
      error: { code: "INTERNAL" },
    });
    c.socket.destroy();
  });

  it("fileAccess forwards the tab id to the backend", async () => {
    const c = await greeted();
    const seen: (number | undefined)[] = [];
    const backend = daemon?.backend;
    if (!backend) throw new Error("no daemon");
    backend.isFileAccessAllowed = (tabId?: number) => {
      seen.push(tabId);
      return Promise.resolve(true);
    };
    c.send({ type: "fileAccess", id: 1, tabId: 9 });
    c.send({ type: "fileAccess", id: 2 });
    await c.next((m) => m.id === 2);
    expect(seen).toEqual([9, undefined]);
    c.socket.destroy();
  });

  it("reports client counts to onClientsChanged on connect and disconnect", async () => {
    const counts: number[] = [];
    const c = await greeted({ onClientsChanged: (count) => counts.push(count) });
    expect(counts).toEqual([1]);
    c.socket.destroy();
    for (let i = 0; i < 50 && counts.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(counts).toEqual([1, 0]);
  });
});
