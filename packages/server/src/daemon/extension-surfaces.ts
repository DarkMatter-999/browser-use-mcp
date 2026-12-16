import {
  BrowserUseError,
  type ConnectedTab,
  type ExtensionInfo,
  type JsonObject,
  type JsonValue,
} from "@browser-use/protocol";
import { type Manifest, readManifest } from "../extensions/manifest";
import type { LoadedExtension } from "../extensions/store";
import type { ExtensionOps } from "./backend";
import type { BrowserCdp, TargetSession } from "./browser-cdp";
import { FrameSurfaceSession } from "./frame-surface-session";
import type { SurfaceInit } from "./launch-backend";

const OPEN_TIMEOUT_MS = 5_000;
const FRONTEND_TIMEOUT_MS = 10_000;
const POLL_MS = 100;
const EXTENSION_URL = /^chrome-extension:\/\/([a-p]{32})\//;
const MAX_PATH_LENGTH = 500;

interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
  parentFrameId?: string;
}

/** What `ExtensionSurfaces` needs from the launch backend (kept narrow so it can be faked). */
export interface SurfaceHost {
  listTabs(): ConnectedTab[];
  sendCommand(
    tabId: number,
    method: string,
    params: JsonObject,
    timeoutMs: number,
  ): Promise<JsonValue>;
  registerSurface(init: SurfaceInit): number;
  unregisterSurface(tabId: number): Promise<void>;
  closeTab(tabId: number): Promise<void>;
  activate(tabId: number): Promise<void>;
  openExtensionPage(
    url: string,
    extensionId: string,
    options?: { fresh?: boolean },
  ): Promise<number>;
}

export interface ExtensionSurfacesOptions {
  backend: SurfaceHost;
  cdp: BrowserCdp;
  extensions: LoadedExtension[];
}

interface DevToolsEntry {
  targetId: string;
  tabId: number;
  session: TargetSession;
  panels: Map<string, number>;
}

interface PanelTab {
  name: string;
  x: number;
  y: number;
}

function invalid(message: string, hint?: string): BrowserUseError {
  return new BrowserUseError("INVALID_ARGUMENT", message, hint === undefined ? {} : { hint });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A relative path inside an extension: no traversal, no absolute path, no scheme. */
export function safeExtensionPath(path: string | undefined): string {
  if (path === undefined || path === "") {
    throw invalid('kind "page" needs a path such as "panel.html"');
  }
  const bad = (): BrowserUseError =>
    invalid(
      `Unsafe extension page path "${path.slice(0, 80)}"`,
      "Use a relative path inside the extension.",
    );
  if (path.length > MAX_PATH_LENGTH) throw bad();
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw bad();
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\:]/.test(decoded)) throw bad();
  const filePart = decoded.split(/[?#]/, 1)[0] ?? "";
  if (filePart === "" || filePart.startsWith("/")) throw bad();
  if (filePart.split("/").some((segment) => segment === ".." || segment === ".")) throw bad();
  return path;
}

export class ExtensionSurfaces implements ExtensionOps {
  readonly #host: SurfaceHost;
  readonly #cdp: BrowserCdp;
  readonly #extensions: Map<string, LoadedExtension>;
  readonly #manifests = new Map<string, Promise<Manifest>>();
  readonly #info = new Map<string, { url: string; title: string }>();
  readonly #byTarget = new Map<string, number>();
  readonly #devtools = new Map<number, DevToolsEntry>();
  readonly #popups = new Map<string, number>();
  readonly #devtoolsPages = new Map<string, string>();
  #discovery: Promise<void> | undefined;
  #listening = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: ExtensionSurfacesOptions) {
    this.#host = options.backend;
    this.#cdp = options.cdp;
    this.#extensions = new Map(options.extensions.map((extension) => [extension.id, extension]));
  }

  async listExtensions(): Promise<ExtensionInfo[]> {
    const infos: ExtensionInfo[] = [];
    for (const extension of this.#extensions.values()) {
      const manifest = await this.#manifest(extension).catch(() => undefined);
      infos.push({
        id: extension.id,
        name: extension.name,
        version: extension.version,
        hasPopup: manifest !== undefined && this.#popupPath(manifest) !== undefined,
        hasOptionsPage: manifest !== undefined && this.#optionsPath(manifest) !== undefined,
        hasDevtoolsPage: manifest !== undefined && typeof manifest.devtools_page === "string",
        siteAccessGranted: extension.grantSiteAccess,
      });
    }
    return infos;
  }

  openDevTools(tabId: number, panel?: string): Promise<number> {
    return this.#serial(async () => {
      const tab = this.#host.listTabs().find((candidate) => candidate.tabId === tabId);
      if (!tab) throw new BrowserUseError("TAB_NOT_CONNECTED", `Tab ${tabId} is not connected`);
      if (tab.kind !== undefined) {
        throw invalid(
          `Tab ${tabId} is an extension surface, not a page`,
          "Open DevTools for an ordinary page tab.",
        );
      }
      let entry = this.#devtools.get(tabId);
      if (entry && !this.#isLive(entry.tabId)) {
        this.#devtools.delete(tabId);
        entry = undefined;
      }
      entry ??= await this.#openDevToolsWindow(tabId);
      return panel === undefined ? entry.tabId : this.#openPanel(entry, tabId, panel);
    });
  }

  openExtension(args: {
    extensionId: string;
    kind: "popup" | "options" | "page";
    path?: string;
    tabId?: number;
  }): Promise<number> {
    return this.#serial(async () => {
      const extension = this.#extensions.get(args.extensionId);
      if (!extension) {
        throw invalid(
          `"${args.extensionId}" is not an enabled extension`,
          "Call browser_extensions to list the extensions that are loaded.",
        );
      }
      const manifest = await this.#manifest(extension);
      const base = `chrome-extension://${extension.id}/`;
      if (args.kind === "options") {
        const path = this.#optionsPath(manifest);
        if (path === undefined) throw invalid(`${extension.name} has no options page`);
        return this.#host.openExtensionPage(base + path, extension.id);
      }
      if (args.kind === "page") {
        return this.#host.openExtensionPage(base + safeExtensionPath(args.path), extension.id);
      }
      return this.#openPopup(extension, manifest, args.tabId);
    });
  }

  // ---- DevTools -----------------------------------------------------------------------------

  async #openDevToolsWindow(tabId: number): Promise<DevToolsEntry> {
    await this.#ensureDiscovery();
    const own = (await this.#host.sendCommand(tabId, "Target.getTargetInfo", {}, 5_000)) as {
      targetInfo?: { targetId?: string };
    };
    const pageTargetId = own.targetInfo?.targetId;
    if (typeof pageTargetId !== "string") {
      throw new BrowserUseError(
        "INTERNAL",
        `Could not identify the browser target of tab ${tabId}`,
      );
    }
    const opened = await this.#cdp.send("Target.openDevTools", { targetId: pageTargetId });
    const targetId = opened.targetId;
    if (typeof targetId !== "string") {
      throw new BrowserUseError("INTERNAL", "Target.openDevTools returned no target");
    }
    const session = await this.#cdp.attach(targetId);
    await session.send("Page.enable", {}).catch(() => undefined);
    const known = (await this.#targets()).find((target) => target.targetId === targetId);
    this.#info.set(targetId, {
      url: known?.url ?? "devtools://devtools/",
      title: known?.title ?? "DevTools",
    });
    const entry: DevToolsEntry = { targetId, tabId: 0, session, panels: new Map() };
    entry.tabId = this.#register({
      targetId,
      kind: "devtools_panel",
      session,
      parentTabId: tabId,
      close: async () => {
        await this.#cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
        this.#devtools.delete(tabId);
      },
    });
    this.#devtools.set(tabId, entry);
    return entry;
  }

  async #openPanel(entry: DevToolsEntry, pageTabId: number, panel: string): Promise<number> {
    const key = panel.toLowerCase();
    const known = entry.panels.get(key);
    if (known !== undefined && this.#isLive(known)) return known;

    await this.#prepareDevtoolsPages();
    // Extension panels are added by the extension's devtools page shortly after DevTools loads.
    let tabs: PanelTab[] = [];
    const deadline = Date.now() + OPEN_TIMEOUT_MS;
    let wanted: PanelTab | undefined;
    for (;;) {
      tabs = await this.#readPanelTabs(entry);
      wanted = tabs.find((candidate) => candidate.name.toLowerCase() === key);
      if (wanted || (tabs.length > 0 && Date.now() >= deadline)) break;
      if (Date.now() >= deadline + FRONTEND_TIMEOUT_MS) break;
      await sleep(POLL_MS);
    }
    if (!wanted) {
      const names = tabs.map((candidate) => candidate.name).join(", ");
      throw invalid(
        `No DevTools panel named "${panel}". Panels found: ${names || "(none)"}`,
        "Pass the panel name exactly as DevTools shows it.",
      );
    }
    const before = new Set(
      (await this.#targets())
        .filter((target) => this.#isPanelCandidate(target, entry))
        .map((target) => target.targetId),
    );
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await entry.session.send("Input.dispatchMouseEvent", {
        type,
        x: wanted.x,
        y: wanted.y,
        button: "left",
        clickCount: 1,
      });
    }
    const target = await this.#waitFor(async () => {
      const candidates = (await this.#targets()).filter(
        (item) => this.#isPanelCandidate(item, entry) && !this.#isRegistered(item.targetId),
      );
      return candidates.find((item) => !before.has(item.targetId)) ?? candidates[0];
    }, `the "${panel}" panel to open`);
    const match = EXTENSION_URL.exec(target.url);
    const child = await this.#cdp.attach(target.targetId);
    await child.send("Page.enable", {}).catch(() => undefined);
    this.#info.set(target.targetId, { url: target.url, title: target.title });
    const tabId = this.#register({
      targetId: target.targetId,
      kind: "devtools_panel",
      session: new FrameSurfaceSession(child, entry.session, target.targetId),
      ...(match?.[1] === undefined ? {} : { extensionId: match[1] }),
      parentTabId: pageTabId,
      close: () => Promise.resolve(),
    });
    entry.panels.set(key, tabId);
    return tabId;
  }

  #isPanelCandidate(target: TargetInfo, entry: DevToolsEntry): boolean {
    if (target.type !== "iframe") return false;
    const match = EXTENSION_URL.exec(target.url);
    if (!match) return false;
    if (target.parentFrameId !== undefined && target.parentFrameId !== entry.targetId) return false;
    const extension = this.#extensions.get(match[1] ?? "");
    if (!extension) return false;
    // The hidden devtools_page iframe is not a panel.
    return !target.url.startsWith(this.#devtoolsPageUrl(extension));
  }

  #devtoolsPageUrl(extension: LoadedExtension): string {
    const cached = this.#devtoolsPages.get(extension.id);
    return cached ?? `chrome-extension://${extension.id}/devtools.html`;
  }

  async #prepareDevtoolsPages(): Promise<void> {
    for (const extension of this.#extensions.values()) {
      const manifest = await this.#manifest(extension).catch(() => undefined);
      if (typeof manifest?.devtools_page === "string") {
        this.#devtoolsPages.set(
          extension.id,
          `chrome-extension://${extension.id}/${manifest.devtools_page}`,
        );
      }
    }
  }

  async #readPanelTabs(entry: DevToolsEntry): Promise<PanelTab[]> {
    const result = (await entry.session.send("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const out = [];
        const walk = (root) => {
          for (const el of root.querySelectorAll("*")) {
            if (el.getAttribute && el.getAttribute("role") === "tab") {
              const name = (el.getAttribute("aria-label") || el.textContent || "").trim();
              const r = el.getBoundingClientRect();
              if (name && r.width > 0 && r.height > 0) out.push({ name, x: r.x + r.width / 2, y: r.y + r.height / 2 });
            }
            if (el.shadowRoot) walk(el.shadowRoot);
          }
        };
        walk(document);
        return out;
      })()`,
    })) as { result?: { value?: unknown } };
    const value = result.result?.value;
    if (!Array.isArray(value)) return [];
    const tabs: PanelTab[] = [];
    for (const item of value as unknown[]) {
      if (
        isRecord(item) &&
        typeof item.name === "string" &&
        typeof item.x === "number" &&
        typeof item.y === "number"
      ) {
        tabs.push({ name: item.name, x: item.x, y: item.y });
      }
    }
    return tabs;
  }

  // ---- Popup --------------------------------------------------------------------------------

  async #openPopup(
    extension: LoadedExtension,
    manifest: Manifest,
    parentTabId: number | undefined,
  ): Promise<number> {
    const popupPath = this.#popupPath(manifest);
    if (popupPath === undefined) throw invalid(`${extension.name} has no popup`);
    const existing = this.#popups.get(extension.id);
    if (existing !== undefined && this.#isLive(existing)) return existing;
    if (parentTabId !== undefined) {
      const parent = this.#host.listTabs().find((candidate) => candidate.tabId === parentTabId);
      if (!parent) {
        throw new BrowserUseError("TAB_NOT_CONNECTED", `Tab ${parentTabId} is not connected`);
      }
      await this.#host.activate(parentTabId);
    }
    await this.#ensureDiscovery();
    const before = await this.#invokeOpenPopup(extension, this.#optionsPath(manifest) ?? popupPath);
    return this.#adoptPopup(extension, parentTabId, before);
  }

  async #adoptPopup(
    extension: LoadedExtension,
    parentTabId: number | undefined,
    before: Set<string>,
  ): Promise<number> {
    const prefix = `chrome-extension://${extension.id}/`;
    const target = await this.#waitFor(
      async () =>
        (await this.#targets()).find(
          (item) =>
            item.type === "page" &&
            item.url.startsWith(prefix) &&
            !before.has(item.targetId) &&
            !this.#isRegistered(item.targetId),
        ),
      "the popup to open",
    );
    const session = await this.#cdp.attach(target.targetId);
    await session.send("Page.enable", {}).catch(() => undefined);
    this.#info.set(target.targetId, { url: target.url, title: target.title });
    const tabId = this.#register({
      targetId: target.targetId,
      kind: "extension_popup",
      session,
      extensionId: extension.id,
      ...(parentTabId === undefined ? {} : { parentTabId }),
      close: async () => {
        await this.#cdp
          .send("Target.closeTarget", { targetId: target.targetId })
          .catch(() => undefined);
      },
    });
    this.#popups.set(extension.id, tabId);
    return tabId;
  }

  /**
   * Calls `chrome.action.openPopup()` in the extension's service worker and returns the targets that
   * existed beforehand. An idle MV3 worker is stopped by the browser, so when there is no running
   * worker (or it fails) the call wakes it with a message from a short-lived extension page and retries.
   */
  async #invokeOpenPopup(extension: LoadedExtension, helperPath: string): Promise<Set<string>> {
    const prefix = `chrome-extension://${extension.id}/`;
    const attempt = async (): Promise<{ before: Set<string> } | { error: unknown }> => {
      const targets = await this.#targets();
      const worker = targets
        .filter((target) => target.type === "service_worker" && target.url.startsWith(prefix))
        .at(-1);
      if (!worker) return { error: undefined };
      const before = new Set(targets.map((target) => target.targetId));
      let session: TargetSession | undefined;
      try {
        session = await this.#cdp.attach(worker.targetId);
        const outcome = (await session.send("Runtime.evaluate", {
          expression: "chrome.action.openPopup()",
          awaitPromise: true,
          returnByValue: true,
        })) as { exceptionDetails?: unknown };
        const details = outcome.exceptionDetails;
        if (isRecord(details)) {
          const exception = isRecord(details.exception) ? details.exception : undefined;
          const description = exception?.description ?? details.text;
          throw new Error(typeof description === "string" ? description : "openPopup failed");
        }
        return { before };
      } catch (error) {
        return { error };
      } finally {
        await session?.detach();
      }
    };
    let result = await attempt();
    if ("before" in result) return result.before;
    await this.#wakeServiceWorker(extension, helperPath);
    const deadline = Date.now() + OPEN_TIMEOUT_MS;
    for (;;) {
      result = await attempt();
      if ("before" in result) return result.before;
      if (Date.now() >= deadline) break;
      await sleep(POLL_MS);
    }
    const reason =
      result.error === undefined
        ? "the extension's service worker did not start"
        : result.error instanceof Error
          ? result.error.message
          : "the browser rejected the request";
    throw new BrowserUseError("UNSUPPORTED_CAPABILITY", "The browser did not open the popup", {
      hint: `${reason}. In a visible window, click the browser window once and retry.`,
    });
  }

  /** Delivering any runtime message starts a stopped service worker, even without a listener. */
  async #wakeServiceWorker(extension: LoadedExtension, helperPath: string): Promise<void> {
    const helper = await this.#host.openExtensionPage(
      `chrome-extension://${extension.id}/${helperPath}`,
      extension.id,
      { fresh: true },
    );
    try {
      await this.#host.sendCommand(
        helper,
        "Runtime.evaluate",
        {
          expression: "chrome.runtime.sendMessage({ type: 'wake' }).catch(() => undefined)",
          awaitPromise: true,
        },
        10_000,
      );
    } finally {
      await this.#host.closeTab(helper).catch(() => undefined);
    }
  }

  // ---- Shared -------------------------------------------------------------------------------

  #register(init: {
    targetId: string;
    kind: SurfaceInit["kind"];
    session: SurfaceInit["session"];
    extensionId?: string;
    parentTabId?: number;
    close(): Promise<void>;
  }): number {
    const { targetId } = init;
    const tabId = this.#host.registerSurface({
      kind: init.kind,
      session: init.session,
      ...(init.extensionId === undefined ? {} : { extensionId: init.extensionId }),
      ...(init.parentTabId === undefined ? {} : { parentTabId: init.parentTabId }),
      url: () => this.#info.get(targetId)?.url ?? "about:blank",
      title: () => this.#info.get(targetId)?.title ?? "",
      close: () => init.close(),
    });
    this.#byTarget.set(targetId, tabId);
    return tabId;
  }

  #isLive(tabId: number): boolean {
    return this.#host.listTabs().some((tab) => tab.tabId === tabId);
  }

  #isRegistered(targetId: string): boolean {
    const tabId = this.#byTarget.get(targetId);
    if (tabId === undefined) return false;
    if (this.#isLive(tabId)) return true;
    this.#byTarget.delete(targetId);
    return false;
  }

  async #targets(): Promise<TargetInfo[]> {
    const result = await this.#cdp.send("Target.getTargets");
    const infos = result.targetInfos;
    if (!Array.isArray(infos)) return [];
    const targets: TargetInfo[] = [];
    for (const item of infos as unknown[]) {
      if (
        isRecord(item) &&
        typeof item.targetId === "string" &&
        typeof item.type === "string" &&
        typeof item.url === "string"
      ) {
        targets.push({
          targetId: item.targetId,
          type: item.type,
          url: item.url,
          title: typeof item.title === "string" ? item.title : "",
          ...(typeof item.parentFrameId === "string" ? { parentFrameId: item.parentFrameId } : {}),
        });
      }
    }
    return targets;
  }

  async #waitFor<T>(
    probe: () => Promise<T | undefined>,
    what: string,
    timeoutMs = OPEN_TIMEOUT_MS,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await probe();
      if (value !== undefined) return value;
      if (Date.now() >= deadline) {
        throw new BrowserUseError("TIMEOUT", `Timed out waiting for ${what}`);
      }
      await sleep(POLL_MS);
    }
  }

  /** Keeps surface bookkeeping in step with browser targets that close behind our back. */
  #ensureDiscovery(): Promise<void> {
    if (!this.#listening) {
      this.#listening = true;
      this.#cdp.onTargetEvent((method, params) => {
        if (method === "Target.targetInfoChanged" && isRecord(params.targetInfo)) {
          const { targetId, url, title } = params.targetInfo;
          if (typeof targetId === "string" && this.#info.has(targetId)) {
            this.#info.set(targetId, {
              url: typeof url === "string" ? url : "",
              title: typeof title === "string" ? title : "",
            });
          }
        } else if (method === "Target.targetDestroyed" && typeof params.targetId === "string") {
          void this.#onTargetDestroyed(params.targetId);
        }
      });
    }
    // A failed attempt is not remembered, so a transient error does not disable discovery for good.
    this.#discovery ??= this.#cdp
      .send("Target.setDiscoverTargets", { discover: true })
      .then(() => undefined)
      .catch((error: unknown) => {
        this.#discovery = undefined;
        throw error;
      });
    return this.#discovery;
  }

  async #onTargetDestroyed(targetId: string): Promise<void> {
    const tabId = this.#byTarget.get(targetId);
    this.#byTarget.delete(targetId);
    this.#info.delete(targetId);
    if (tabId === undefined) return;
    for (const [parent, entry] of this.#devtools) {
      if (entry.tabId === tabId) this.#devtools.delete(parent);
    }
    for (const [extensionId, popup] of this.#popups) {
      if (popup === tabId) this.#popups.delete(extensionId);
    }
    await this.#host.unregisterSurface(tabId).catch(() => undefined);
  }

  #manifest(extension: LoadedExtension): Promise<Manifest> {
    let manifest = this.#manifests.get(extension.id);
    if (!manifest) {
      manifest = readManifest(extension.dir);
      this.#manifests.set(extension.id, manifest);
    }
    return manifest;
  }

  #popupPath(manifest: Manifest): string | undefined {
    const action = isRecord(manifest.action) ? manifest.action : undefined;
    const popup = action?.default_popup;
    return typeof popup === "string" && popup !== "" ? popup : undefined;
  }

  #optionsPath(manifest: Manifest): string | undefined {
    if (typeof manifest.options_page === "string" && manifest.options_page !== "") {
      return manifest.options_page;
    }
    const ui = isRecord(manifest.options_ui) ? manifest.options_ui : undefined;
    return typeof ui?.page === "string" && ui.page !== "" ? ui.page : undefined;
  }

  /** Surface opening is serialised so two callers cannot open the same DevTools window twice. */
  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
