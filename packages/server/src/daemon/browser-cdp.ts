import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { BrowserUseError, type JsonObject } from "@browser-use/protocol";
import { WebSocket } from "ws";
import type { CdpEvent, CdpSessionLike } from "./cdp-session";

const REQUEST_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 50;
const DEFAULT_ENDPOINT_TIMEOUT_MS = 10_000;

type RawData = Buffer | ArrayBuffer | Buffer[] | string;

/** The slice of `ws.WebSocket` used here; tests inject a fake. */
export interface CdpSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  on(event: "open" | "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "message", listener: (data: RawData) => void): unknown;
}

export interface BrowserCdpOptions {
  webSocket?: new (url: string) => CdpSocket;
}

interface Pending {
  resolve(value: JsonObject): void;
  reject(error: BrowserUseError): void;
  timer: ReturnType<typeof setTimeout>;
}

type EventListener = (event: CdpEvent) => void;

function disconnected(reason: string): BrowserUseError {
  return new BrowserUseError("BRIDGE_DISCONNECTED", `Browser debugging connection ${reason}`, {
    hint: "The browser closed or crashed. Retry to start it again.",
  });
}

function decode(data: RawData): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A flattened-session view of one attached target. */
export class TargetSession implements CdpSessionLike {
  readonly #owner: BrowserCdp;
  readonly #listeners = new Set<EventListener>();
  readonly sessionId: string;

  constructor(owner: BrowserCdp, sessionId: string) {
    this.#owner = owner;
    this.sessionId = sessionId;
  }

  send(method: string, params: JsonObject = {}): Promise<unknown> {
    return this.#owner.send(method, params, this.sessionId);
  }

  on(_event: "event", listener: EventListener): this {
    this.#listeners.add(listener);
    return this;
  }

  off(_event: "event", listener: EventListener): this {
    this.#listeners.delete(listener);
    return this;
  }

  /** @internal Called by the owner for events carrying this session id. */
  deliver(event: CdpEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // A faulty listener must not break event delivery for the rest.
      }
    }
  }

  async detach(): Promise<void> {
    this.#owner.forget(this.sessionId);
    this.#listeners.clear();
    await this.#owner
      .send("Target.detachFromTarget", { sessionId: this.sessionId })
      .catch(() => undefined);
  }
}

/** Browser-level CDP client over the loopback debugging socket. */
export class BrowserCdp {
  readonly #socket: CdpSocket;
  readonly #pending = new Map<number, Pending>();
  readonly #sessions = new Map<string, TargetSession>();
  readonly #targetListeners = new Set<(method: string, params: JsonObject) => void>();
  readonly #closedPromise: Promise<void>;
  #resolveClosed: () => void = () => undefined;
  #nextId = 1;
  #isClosed = false;

  private constructor(socket: CdpSocket) {
    this.#socket = socket;
    this.#closedPromise = new Promise((resolve) => {
      this.#resolveClosed = resolve;
    });
    socket.on("message", (data) => {
      this.#onMessage(data);
    });
    socket.on("close", () => {
      this.#onClose();
    });
    socket.on("error", () => undefined);
  }

  get closed(): Promise<void> {
    return this.#closedPromise;
  }

  static connect(url: string, options: BrowserCdpOptions = {}): Promise<BrowserCdp> {
    const Socket = options.webSocket ?? WebSocket;
    return new Promise((resolve, reject) => {
      const socket = new Socket(url);
      let settled = false;
      const timer = setTimeout(() => {
        fail(new BrowserUseError("TIMEOUT", "Timed out connecting to the browser debugging port"));
        socket.close();
      }, CONNECT_TIMEOUT_MS);
      const fail = (error: BrowserUseError): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      socket.on("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new BrowserCdp(socket));
      });
      socket.on("error", (error) => {
        fail(disconnected(`failed: ${error.message}`));
      });
      socket.on("close", () => {
        fail(disconnected("closed before it opened"));
      });
    });
  }

  send(method: string, params: JsonObject = {}, sessionId?: string): Promise<JsonObject> {
    if (this.#isClosed) return Promise.reject(disconnected("is closed"));
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new BrowserUseError("TIMEOUT", `${method} timed out after 30s`));
      }, REQUEST_TIMEOUT_MS);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#socket.send(
          JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }),
        );
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(disconnected(`write failed: ${error instanceof Error ? error.message : "error"}`));
      }
    });
  }

  async attach(targetId: string): Promise<TargetSession> {
    const result = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = result.sessionId;
    if (typeof sessionId !== "string" || sessionId === "") {
      throw new BrowserUseError("INTERNAL", "Target.attachToTarget returned no session id");
    }
    const session = new TargetSession(this, sessionId);
    this.#sessions.set(sessionId, session);
    return session;
  }

  /** Browser-level target events (`Target.targetCreated`, `Target.targetDestroyed`, …). */
  onTargetEvent(listener: (method: string, params: JsonObject) => void): () => void {
    this.#targetListeners.add(listener);
    return () => {
      this.#targetListeners.delete(listener);
    };
  }

  /** @internal Used by `TargetSession.detach`. */
  forget(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  close(): Promise<void> {
    if (!this.#isClosed) this.#socket.close();
    return this.#closedPromise;
  }

  #onMessage(data: RawData): void {
    let message: unknown;
    try {
      message = JSON.parse(decode(data));
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.id === "number") {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.#pending.delete(message.id);
      if (isRecord(message.error)) {
        const text = message.error.message;
        pending.reject(
          new BrowserUseError("INTERNAL", typeof text === "string" ? text : "CDP command failed"),
        );
      } else {
        pending.resolve(isRecord(message.result) ? (message.result as JsonObject) : {});
      }
      return;
    }
    if (typeof message.method !== "string") return;
    const params = isRecord(message.params) ? message.params : {};
    if (typeof message.sessionId === "string") {
      this.#sessions.get(message.sessionId)?.deliver({ method: message.method, params });
      return;
    }
    for (const listener of [...this.#targetListeners]) {
      try {
        listener(message.method, params as JsonObject);
      } catch {
        // A faulty listener must not break event delivery for the rest.
      }
    }
  }

  #onClose(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    const error = disconnected("closed");
    for (const [id, pending] of [...this.#pending]) {
      clearTimeout(pending.timer);
      this.#pending.delete(id);
      pending.reject(error);
    }
    this.#sessions.clear();
    this.#resolveClosed();
  }
}

const PORT = /^\d{1,5}$/;
const BROWSER_PATH = /^\/devtools\/browser\/[A-Za-z0-9-]+$/;

function parseActivePort(content: string): string | undefined {
  const [portLine, pathLine] = content.split(/\r?\n/);
  const port = portLine?.trim() ?? "";
  const path = pathLine?.trim() ?? "";
  if (!PORT.test(port) || Number(port) < 1 || Number(port) > 65535) return undefined;
  if (!BROWSER_PATH.test(path)) return undefined;
  return `ws://127.0.0.1:${Number(port)}${path}`;
}

/** DevToolsActivePort is two short lines; anything larger is not ours. */
const MAX_ACTIVE_PORT_BYTES = 4096;

/** Reads `<profileDir>/DevToolsActivePort` and returns the loopback browser websocket url. */
export async function readDevToolsEndpoint(
  profileDir: string,
  options: { timeoutMs?: number } = {},
): Promise<string> {
  const file = join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_ENDPOINT_TIMEOUT_MS);
  for (;;) {
    const size = (await stat(file).catch(() => undefined))?.size;
    const content =
      size === undefined || size > MAX_ACTIVE_PORT_BYTES
        ? undefined
        : await readFile(file, "utf8").catch(() => undefined);
    const url = content === undefined ? undefined : parseActivePort(content);
    if (url !== undefined) return url;
    if (Date.now() >= deadline) {
      throw new BrowserUseError(
        "TIMEOUT",
        `The browser did not publish a valid debugging endpoint in ${file}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}
