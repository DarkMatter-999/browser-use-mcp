import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserCdp, readDevToolsEndpoint } from "../src/daemon/browser-cdp";

interface Sent {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

class FakeSocket extends EventEmitter {
  static last: FakeSocket | undefined;
  readonly sent: Sent[] = [];
  readyState = 0;
  closed = false;
  constructor(readonly url: string) {
    super();
    FakeSocket.last = this;
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open");
    });
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Sent);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit("close");
  }
  receive(message: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
  /** Peer-initiated close (browser exits). */
  drop(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

const options = { webSocket: FakeSocket as never };

async function connect(): Promise<{ cdp: BrowserCdp; socket: FakeSocket }> {
  const cdp = await BrowserCdp.connect("ws://127.0.0.1:1/devtools/browser/x", options);
  const socket = FakeSocket.last;
  if (!socket) throw new Error("no socket");
  return { cdp, socket };
}

afterEach(() => {
  vi.useRealTimers();
  FakeSocket.last = undefined;
});

describe("BrowserCdp", () => {
  it("connects to the given url", async () => {
    const { socket } = await connect();
    expect(socket.url).toBe("ws://127.0.0.1:1/devtools/browser/x");
  });

  it("rejects connect when the socket errors before opening", async () => {
    // A socket that errors before it ever opens (connection refused).
    class Refusing extends EventEmitter {
      readyState = 0;
      constructor(readonly url: string) {
        super();
        queueMicrotask(() => this.emit("error", new Error("ECONNREFUSED")));
      }
      send(): void {
        // never connected
      }
      close(): void {
        // never connected
      }
    }
    await expect(
      BrowserCdp.connect("ws://127.0.0.1:1/x", { webSocket: Refusing }),
    ).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
  });

  it("sends increasing ids and resolves each response to the right promise", async () => {
    const { cdp, socket } = await connect();
    const first = cdp.send("Target.getTargets");
    const second = cdp.send("Browser.getVersion", { a: 1 });
    expect(socket.sent.map((message) => message.id)).toEqual([1, 2]);
    expect(socket.sent[1]).toMatchObject({ method: "Browser.getVersion", params: { a: 1 } });
    socket.receive({ id: 2, result: { product: "Chrome" } });
    socket.receive({ id: 1, result: { targetInfos: [] } });
    await expect(second).resolves.toEqual({ product: "Chrome" });
    await expect(first).resolves.toEqual({ targetInfos: [] });
  });

  it("rejects with the CDP error message", async () => {
    const { cdp, socket } = await connect();
    const pending = cdp.send("Target.openDevTools", { targetId: "t" });
    socket.receive({ id: 1, error: { code: -32000, message: "Not allowed" } });
    await expect(pending).rejects.toThrow("Not allowed");
  });

  it("ignores malformed and unknown frames without throwing", async () => {
    const { cdp, socket } = await connect();
    socket.emit("message", Buffer.from("not json"));
    socket.receive({ id: 999, result: {} });
    socket.receive("string");
    socket.receive(null);
    const pending = cdp.send("X");
    socket.receive({ id: 1, result: {} });
    await expect(pending).resolves.toEqual({});
  });

  it("attach sends Target.attachToTarget flatten and returns a session that carries its sessionId", async () => {
    const { cdp, socket } = await connect();
    const attaching = cdp.attach("TARGET-1");
    expect(socket.sent[0]).toMatchObject({
      method: "Target.attachToTarget",
      params: { targetId: "TARGET-1", flatten: true },
    });
    socket.receive({ id: 1, result: { sessionId: "S1" } });
    const session = await attaching;
    const call = session.send("Page.enable", { x: 1 });
    expect(socket.sent[1]).toMatchObject({
      method: "Page.enable",
      params: { x: 1 },
      sessionId: "S1",
    });
    socket.receive({ id: 2, sessionId: "S1", result: { ok: true } });
    await expect(call).resolves.toEqual({ ok: true });
  });

  it("delivers events only to the session they belong to", async () => {
    const { cdp, socket } = await connect();
    const a = cdp.attach("A");
    socket.receive({ id: 1, result: { sessionId: "SA" } });
    const sessionA = await a;
    const b = cdp.attach("B");
    socket.receive({ id: 2, result: { sessionId: "SB" } });
    const sessionB = await b;
    const seenA: string[] = [];
    const seenB: string[] = [];
    sessionA.on("event", (event) => seenA.push(event.method));
    sessionB.on("event", (event) => seenB.push(event.method));
    socket.receive({ method: "Page.loadEventFired", sessionId: "SA", params: {} });
    socket.receive({ method: "DOM.documentUpdated", sessionId: "SB", params: {} });
    socket.receive({ method: "Target.targetCreated", params: {} });
    expect(seenA).toEqual(["Page.loadEventFired"]);
    expect(seenB).toEqual(["DOM.documentUpdated"]);
  });

  it("off() stops delivery", async () => {
    const { cdp, socket } = await connect();
    const attaching = cdp.attach("A");
    socket.receive({ id: 1, result: { sessionId: "SA" } });
    const session = await attaching;
    const seen: string[] = [];
    const listener = (event: { method: string }) => seen.push(event.method);
    session.on("event", listener);
    session.off("event", listener);
    socket.receive({ method: "X.y", sessionId: "SA" });
    expect(seen).toEqual([]);
  });

  it("detach sends Target.detachFromTarget and stops the session receiving events", async () => {
    const { cdp, socket } = await connect();
    const attaching = cdp.attach("A");
    socket.receive({ id: 1, result: { sessionId: "SA" } });
    const session = await attaching;
    const seen: string[] = [];
    session.on("event", (event) => seen.push(event.method));
    const detaching = session.detach();
    expect(socket.sent[1]).toMatchObject({
      method: "Target.detachFromTarget",
      params: { sessionId: "SA" },
    });
    socket.receive({ id: 2, result: {} });
    await detaching;
    socket.receive({ method: "X.y", sessionId: "SA" });
    expect(seen).toEqual([]);
  });

  it("detach on an already-closed connection does not throw", async () => {
    const { cdp, socket } = await connect();
    const attaching = cdp.attach("A");
    socket.receive({ id: 1, result: { sessionId: "SA" } });
    const session = await attaching;
    socket.drop();
    await expect(session.detach()).resolves.toBeUndefined();
  });

  it("emits target events (browser-level and session-level) to onTargetEvent listeners", async () => {
    const { cdp, socket } = await connect();
    const events: [string, unknown][] = [];
    const stop = cdp.onTargetEvent((method, params) => events.push([method, params]));
    socket.receive({ method: "Target.targetCreated", params: { targetInfo: { targetId: "t" } } });
    socket.receive({ method: "Page.frameNavigated", sessionId: "S", params: {} });
    expect(events).toEqual([["Target.targetCreated", { targetInfo: { targetId: "t" } }]]);
    stop();
    socket.receive({ method: "Target.targetDestroyed", params: { targetId: "t" } });
    expect(events).toHaveLength(1);
  });

  it("a throwing listener does not break other listeners or the socket", async () => {
    const { cdp, socket } = await connect();
    const seen: string[] = [];
    cdp.onTargetEvent(() => {
      throw new Error("boom");
    });
    cdp.onTargetEvent((method) => seen.push(method));
    socket.receive({ method: "Target.targetCreated", params: {} });
    expect(seen).toEqual(["Target.targetCreated"]);
  });

  it("socket close rejects pending sends with BRIDGE_DISCONNECTED, resolves closed, and rejects later sends", async () => {
    const { cdp, socket } = await connect();
    const pending = cdp.send("Target.getTargets");
    socket.drop();
    await expect(pending).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
    await expect(cdp.closed).resolves.toBeUndefined();
    await expect(cdp.send("Again")).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
  });

  it("close() closes the socket and resolves closed", async () => {
    const { cdp, socket } = await connect();
    await cdp.close();
    expect(socket.closed).toBe(true);
    await expect(cdp.closed).resolves.toBeUndefined();
  });

  it("a send that never gets a response rejects with TIMEOUT after 30 seconds", async () => {
    const { cdp } = await connect();
    vi.useFakeTimers();
    const pending = cdp.send("Never");
    const assertion = expect(pending).rejects.toMatchObject({ code: "TIMEOUT" });
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
  });

  it("a response after timeout is ignored", async () => {
    const { cdp, socket } = await connect();
    vi.useFakeTimers();
    const pending = cdp.send("Slow");
    const assertion = expect(pending).rejects.toMatchObject({ code: "TIMEOUT" });
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
    expect(() => {
      socket.receive({ id: 1, result: {} });
    }).not.toThrow();
  });
});

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bu-cdp-"));
  tempDirs.push(dir);
  return dir;
}

describe("readDevToolsEndpoint", () => {
  it("builds a loopback websocket url from DevToolsActivePort", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "DevToolsActivePort"), "41234\n/devtools/browser/abc-123\n");
    await expect(readDevToolsEndpoint(dir)).resolves.toBe(
      "ws://127.0.0.1:41234/devtools/browser/abc-123",
    );
  });

  it("waits for the file to appear", async () => {
    const dir = await tmp();
    setTimeout(() => {
      void writeFile(join(dir, "DevToolsActivePort"), "5555\n/devtools/browser/zz\n");
    }, 120);
    await expect(readDevToolsEndpoint(dir, { timeoutMs: 3000 })).resolves.toBe(
      "ws://127.0.0.1:5555/devtools/browser/zz",
    );
  });

  it("keeps polling past a half-written file", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "DevToolsActivePort"), "5555");
    setTimeout(() => {
      void writeFile(join(dir, "DevToolsActivePort"), "5555\n/devtools/browser/zz\n");
    }, 120);
    await expect(readDevToolsEndpoint(dir, { timeoutMs: 3000 })).resolves.toBe(
      "ws://127.0.0.1:5555/devtools/browser/zz",
    );
  });

  it("ignores an oversized DevToolsActivePort instead of reading it", async () => {
    const dir = await tmp();
    await writeFile(
      join(dir, "DevToolsActivePort"),
      `5555\n/devtools/browser/${"a".repeat(10_000)}\n`,
    );
    await expect(readDevToolsEndpoint(dir, { timeoutMs: 200 })).rejects.toMatchObject({
      code: "TIMEOUT",
    });
  });

  it("times out with TIMEOUT when the file never appears", async () => {
    const dir = await tmp();
    await expect(readDevToolsEndpoint(dir, { timeoutMs: 150 })).rejects.toMatchObject({
      code: "TIMEOUT",
    });
  });

  it("rejects a hostile port or path rather than building a url from it", async () => {
    for (const content of [
      "99999\n/devtools/browser/x\n",
      "abc\n/devtools/browser/x\n",
      "1234\nhttp://evil.example/\n",
      "1234\n/devtools/browser/../../x\n",
      "1234\n/devtools/browser/x y\n",
    ]) {
      const dir = await tmp();
      await writeFile(join(dir, "DevToolsActivePort"), content);
      await expect(readDevToolsEndpoint(dir, { timeoutMs: 150 }), content).rejects.toMatchObject({
        code: expect.stringMatching(/TIMEOUT|INVALID_ARGUMENT/) as string,
      });
    }
  });
});

describe("BrowserCdp over a real websocket", () => {
  it("round-trips a command, delivers events and resolves closed when the server goes away", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (socket) => {
      socket.on("message", (data) => {
        const request = JSON.parse((data as Buffer).toString("utf8")) as {
          id: number;
          method: string;
        };
        socket.send(JSON.stringify({ id: request.id, result: { echoed: request.method } }));
        socket.send(JSON.stringify({ method: "Target.targetCreated", params: { n: 1 } }));
      });
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const cdp = await BrowserCdp.connect(`ws://127.0.0.1:${port}/devtools/browser/x`);
      const events: string[] = [];
      cdp.onTargetEvent((method) => events.push(method));
      await expect(cdp.send("Browser.getVersion")).resolves.toEqual({
        echoed: "Browser.getVersion",
      });
      await vi.waitFor(() => {
        expect(events).toEqual(["Target.targetCreated"]);
      });
      for (const client of server.clients) client.terminate();
      await cdp.closed;
      await expect(cdp.send("x")).rejects.toMatchObject({ code: "BRIDGE_DISCONNECTED" });
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  });

  it("rejects connect to a closed port with BRIDGE_DISCONNECTED", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => {
      server.close(resolve);
    });
    await expect(BrowserCdp.connect(`ws://127.0.0.1:${port}/x`)).rejects.toMatchObject({
      code: "BRIDGE_DISCONNECTED",
    });
  });
});
