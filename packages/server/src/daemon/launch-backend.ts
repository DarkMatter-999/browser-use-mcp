import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { basename, dirname, join, posix, win32 } from "node:path";
import { chromium, type BrowserContext, type Download, type Page } from "playwright-core";
import {
  BrowserUseError,
  type BackendCapabilities,
  type ConnectedTab,
  type DownloadInfo,
  type JsonObject,
  type JsonValue,
  type PendingDialog,
  type TabKind,
  jsonValueSchema,
  pendingDialogSchema,
} from "@browser-use/protocol";
import type { BrowserProfile } from "../config";
import { discoverBrowser, type DiscoveredBrowser } from "./browser-discovery";
import { prepareProfileDirectory } from "./profile-directory";
import type { BrowserBackend, CdpEventListener, ExtensionOps } from "./backend";
import { BrowserCdp, readDevToolsEndpoint } from "./browser-cdp";
import type { CdpSessionLike } from "./cdp-session";
import { prepareDevToolsPreferences } from "./devtools-preferences";
import { loadUnpackedExtension } from "./extension-loader";
import { ExtensionSurfaces } from "./extension-surfaces";
import type { LoadedExtension } from "../extensions/store";

export interface LaunchBackendOptions {
  profile: BrowserProfile;
  /** Persistent profile path for `default`; parent directory used for guest temp data. */
  profileDir: string;
  executablePath?: string;
  downloadDir: string;
  /** `false` opens a visible window. Defaults to true. */
  headless?: boolean;
  /** Enabled extensions to load. Ignored for the guest profile. */
  extensions?: LoadedExtension[];
  /** A browser already chosen by the caller; skips discovery. */
  browser?: DiscoveredBrowser;
}

type LaunchPersistentContext = (
  userDataDir: string,
  options: Parameters<typeof chromium.launchPersistentContext>[1],
) => Promise<BrowserContext>;

export interface LaunchBackendDeps {
  discoverBrowser(): Promise<DiscoveredBrowser>;
  launchPersistentContext: LaunchPersistentContext;
  /** Loads an unpacked extension into the launched browser and returns the id it was given. */
  loadUnpackedExtension: (context: BrowserContext, dir: string) => Promise<string>;
  /** Connects the raw browser-level CDP client once the launched browser publishes its endpoint. */
  connectBrowserCdp(profileDir: string): Promise<BrowserCdp>;
  makeGuestProfileDir(persistentProfileDir: string): Promise<string>;
  removeGuestProfileDir(path: string): Promise<void>;
  verifyGuestProfile(
    context: BrowserContext,
    browser: DiscoveredBrowser,
    userDataDir: string,
  ): Promise<boolean>;
}

/** A non-page tab: a DevTools panel, extension popup or extension page driven over raw CDP. */
export interface SurfaceInit {
  kind: Exclude<TabKind, "page">;
  session: CdpSessionLike;
  extensionId?: string;
  parentTabId?: number;
  url(): string;
  title(): string;
  /** Closes the underlying target. Called by `closeTab` and when the parent tab goes away. */
  close(): Promise<void>;
}

interface TabSession {
  session: CdpSessionLike;
  page?: Page;
  surface?: SurfaceInit;
  /** Set on ordinary pages that show an extension's own page (options, explicit paths). */
  kind?: TabKind;
  extensionId?: string;
  /** Stops the backend's own event listener on a surface session. */
  release?: () => void;
  title: string;
}

function dialogOpenError(dialog: PendingDialog): BrowserUseError {
  return new BrowserUseError(
    "DIALOG_OPEN",
    `A ${dialog.type} dialog is open: "${dialog.message}"`,
    {
      hint: "Call browser_handle_dialog with accept true or false.",
      details: {
        type: dialog.type,
        message: dialog.message,
        url: dialog.url,
        ...(dialog.defaultPrompt === undefined ? {} : { defaultPrompt: dialog.defaultPrompt }),
      },
    },
  );
}

function unsupportedGuestSession(cause?: unknown): BrowserUseError {
  return new BrowserUseError(
    "UNSUPPORTED_CAPABILITY",
    "The selected browser did not start an actual guest profile",
    {
      hint: "Use BROWSER_USE_PROFILE=default, or choose a browser build that supports guest mode.",
      ...(cause === undefined ? {} : { cause }),
    },
  );
}

async function verifyGuestProfile(
  context: BrowserContext,
  browser: DiscoveredBrowser,
  userDataDir: string,
): Promise<boolean> {
  const pages = context.pages();
  const page = pages[0] ?? (await context.newPage());
  const temporaryPage = pages.length === 0;
  try {
    const versionPage =
      browser.browserName === "Microsoft Edge" ? "edge://version" : "chrome://version";
    await page.goto(versionPage);
    const profilePath = await page.locator("#profile_path").innerText({ timeout: 5_000 });
    return isGuestProfilePath(profilePath.trim(), userDataDir);
  } catch {
    return false;
  } finally {
    if (temporaryPage) await page.close().catch(() => undefined);
    else await page.goto("about:blank").catch(() => undefined);
  }
}

/**
 * Playwright launches a fresh user-data directory for guest mode. Chrome-family browsers create
 * the active guest profile as a non-Default direct child of that directory; the exact name can
 * vary by browser/version/locale, so validate the path relationship rather than a display label.
 */
export function isGuestProfilePath(
  profilePath: string,
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathOps = platform === "win32" ? win32 : posix;
  const relativePath = pathOps.relative(pathOps.resolve(userDataDir), pathOps.resolve(profilePath));
  if (
    relativePath === "" ||
    pathOps.isAbsolute(relativePath) ||
    relativePath === ".." ||
    relativePath.startsWith(`..${pathOps.sep}`) ||
    relativePath.includes(pathOps.sep)
  ) {
    return false;
  }
  return relativePath.toLowerCase() !== "default";
}

const defaultDeps = (executablePath?: string): LaunchBackendDeps => ({
  discoverBrowser: () =>
    discoverBrowser(process.platform, {
      ...process.env,
      ...(executablePath === undefined ? {} : { BROWSER_USE_CHROME_PATH: executablePath }),
    }),
  launchPersistentContext: (userDataDir, options) =>
    chromium.launchPersistentContext(userDataDir, options),
  loadUnpackedExtension,
  connectBrowserCdp: async (profileDir) =>
    BrowserCdp.connect(await readDevToolsEndpoint(profileDir)),
  makeGuestProfileDir: (profileDir) => mkdtemp(join(dirname(profileDir), "guest-")),
  removeGuestProfileDir: (path) => rm(path, { recursive: true, force: true }),
  verifyGuestProfile,
});

export class LaunchBackend implements BrowserBackend {
  readonly kind = "headless" as const;
  get capabilities(): BackendCapabilities {
    return {
      cdp: true,
      downloads: true,
      dialogs: true,
      fileAccess: true,
      pointer: true,
      extensions: this.#extensions !== undefined,
    };
  }
  get extensions(): ExtensionOps | undefined {
    return this.#extensions;
  }
  readonly browser: DiscoveredBrowser;
  readonly browserName: string;
  readonly profile: BrowserProfile;
  /** Raw browser-level client; present only when extensions are loaded. */
  readonly cdp: BrowserCdp | undefined;
  readonly loadedExtensions: LoadedExtension[];
  readonly #context: BrowserContext;
  readonly #deps: LaunchBackendDeps;
  readonly #guestProfileDir: string | undefined;
  readonly #downloadDir: string;
  readonly #tabs = new Map<number, TabSession>();
  readonly #dialogs = new Map<number, PendingDialog>();
  readonly #pendingCommands = new Map<number, Set<(error: BrowserUseError) => void>>();
  readonly #pageIds = new WeakMap<Page, Promise<number>>();
  readonly #tabListeners = new Set<(tabs: ConnectedTab[]) => void>();
  readonly #removedListeners = new Set<(tabId: number) => void>();
  readonly #downloadListeners = new Set<(downloads: DownloadInfo[]) => void>();
  readonly #downloads = new Map<number, DownloadInfo>();
  readonly #disconnected: Promise<void>;
  readonly #disconnectListeners = new Set<() => void>();
  #resolveDisconnected!: () => void;
  readonly #removing = new Map<number, Promise<void>>();
  #extensions: ExtensionOps | undefined;
  #nextTabId = 0;
  #downloadSequence = 0;
  #connected = true;
  #closePromise: Promise<void> | undefined;

  private constructor(
    context: BrowserContext,
    browser: DiscoveredBrowser,
    profile: BrowserProfile,
    downloadDir: string,
    deps: LaunchBackendDeps,
    guestProfileDir: string | undefined,
    cdp: BrowserCdp | undefined,
    loadedExtensions: LoadedExtension[],
  ) {
    this.cdp = cdp;
    this.loadedExtensions = loadedExtensions;
    this.#context = context;
    this.browser = browser;
    this.browserName = browser.browserName;
    this.profile = profile;
    this.#downloadDir = downloadDir;
    this.#deps = deps;
    this.#guestProfileDir = guestProfileDir;
    this.#disconnected = new Promise((resolve) => {
      this.#resolveDisconnected = resolve;
    });
    context.on("page", (page) => {
      void this.#registerPage(page);
    });
    context.on("close", () => {
      this.#markDisconnected();
    });
  }

  static async create(
    options: LaunchBackendOptions,
    deps: Partial<LaunchBackendDeps> = {},
  ): Promise<LaunchBackend> {
    const runtimeDeps = { ...defaultDeps(options.executablePath), ...deps };
    const browser = options.browser ?? (await runtimeDeps.discoverBrowser());
    let profileDir = options.profileDir;
    let guestProfileDir: string | undefined;
    if (options.profile === "guest") {
      guestProfileDir = await runtimeDeps.makeGuestProfileDir(options.profileDir);
      profileDir = guestProfileDir;
    }

    const extensions = options.profile === "guest" ? [] : (options.extensions ?? []);

    let launchedContext: BrowserContext | undefined;
    let cdp: BrowserCdp | undefined;
    try {
      await prepareProfileDirectory(profileDir);
      await mkdir(options.downloadDir, { recursive: true, mode: 0o700 });
      if (extensions.length > 0) {
        await prepareDevToolsPreferences(profileDir);
        // A leftover endpoint file from a crashed run must not be mistaken for this launch's.
        await rm(join(profileDir, "DevToolsActivePort"), { force: true });
      }
      try {
        launchedContext = await runtimeDeps.launchPersistentContext(profileDir, {
          executablePath: browser.executablePath,
          headless: options.headless ?? true,
          acceptDownloads: true,
          ...(extensions.length > 0 ? { ignoreDefaultArgs: ["--disable-extensions"] } : {}),
          args:
            options.profile === "guest"
              ? ["--guest"]
              : extensions.length > 0
                ? [
                    // Extensions are loaded over the pipe after launch; --load-extension is ignored by
                    // branded Chrome 137+. The debugging port serves the surfaces, not the loading.
                    "--enable-unsafe-extension-debugging",
                    "--remote-debugging-port=0",
                    "--window-size=1600,1000",
                  ]
                : [],
        });
      } catch (error) {
        if (options.profile === "guest") throw unsupportedGuestSession(error);
        throw error;
      }
      if (
        options.profile === "guest" &&
        !(await runtimeDeps.verifyGuestProfile(launchedContext, browser, profileDir))
      ) {
        throw unsupportedGuestSession();
      }
      for (const extension of extensions) {
        const loadedId = await runtimeDeps.loadUnpackedExtension(launchedContext, extension.dir);
        if (loadedId !== extension.id) {
          throw new BrowserUseError(
            "INTERNAL",
            `The browser loaded "${extension.name}" as ${loadedId}, but ${extension.id} was expected`,
            {
              hint: "Remove the extension (browseruse-mcp extensions remove <name>) and add it again.",
            },
          );
        }
      }
      if (extensions.length > 0) {
        try {
          cdp = await runtimeDeps.connectBrowserCdp(profileDir);
        } catch (error) {
          throw new BrowserUseError(
            "INTERNAL",
            "Could not connect to the browser's debugging port, which extension control needs",
            {
              hint: "Disable the extensions (browseruse-mcp extensions disable <name>) and restart the daemon, or check the daemon log.",
              cause: error,
            },
          );
        }
      }
      const backend = new LaunchBackend(
        launchedContext,
        browser,
        options.profile,
        options.downloadDir,
        runtimeDeps,
        guestProfileDir,
        cdp,
        extensions,
      );
      await Promise.all(launchedContext.pages().map((page) => backend.#registerPage(page)));
      if (cdp) {
        backend.setExtensionOps(new ExtensionSurfaces({ backend, cdp, extensions }));
      }
      return backend;
    } catch (error) {
      await cdp?.close().catch(() => undefined);
      if (launchedContext) await launchedContext.close().catch(() => undefined);
      if (guestProfileDir)
        await runtimeDeps.removeGuestProfileDir(guestProfileDir).catch(() => undefined);
      throw error;
    }
  }

  isConnected(): boolean {
    return this.#connected;
  }

  listTabs(): ConnectedTab[] {
    return [...this.#tabs.entries()].map(([tabId, tab]) => {
      const pendingDialog = this.#dialogs.get(tabId);
      const { surface } = tab;
      const kind = surface?.kind ?? tab.kind;
      const extensionId = surface?.extensionId ?? tab.extensionId;
      const currentUrl = surface ? surface.url() : (tab.page?.url() ?? "");
      return {
        tabId,
        url: currentUrl === "" ? "about:blank" : currentUrl,
        title: surface ? surface.title() : tab.title,
        ...(kind === undefined ? {} : { kind }),
        ...(extensionId === undefined ? {} : { extensionId }),
        ...(surface?.parentTabId === undefined ? {} : { parentTabId: surface.parentTabId }),
        ...(pendingDialog === undefined ? {} : { pendingDialog }),
      };
    });
  }

  listDownloads(): DownloadInfo[] {
    return [...this.#downloads.values()].sort((a, b) => a.sequence - b.sequence);
  }

  async openTab(url: string): Promise<number> {
    this.#requireConnected();
    const page = await this.#context.newPage();
    const tabId = await this.#registerPage(page);
    await page.goto(url);
    const tab = this.#tabs.get(tabId);
    if (tab) tab.title = await page.title().catch(() => "");
    this.#emitTabs();
    return tabId;
  }

  async closeTab(tabId: number): Promise<void> {
    this.#requireConnected();
    const tab = this.#tabs.get(tabId);
    if (!tab) throw new BrowserUseError("TAB_NOT_CONNECTED", `Tab ${tabId} is not connected`);
    if (tab.surface) {
      await tab.surface.close();
      await this.#removeTab(tabId);
      return;
    }
    await tab.page?.close();
    await this.#removeTab(tabId);
  }

  /** Brings a page tab to the front (needed before opening a popup in a window). */
  async activate(tabId: number): Promise<void> {
    this.#requireConnected();
    const tab = this.#tabs.get(tabId);
    if (!tab) throw new BrowserUseError("TAB_NOT_CONNECTED", `Tab ${tabId} is not connected`);
    await tab.page?.bringToFront();
  }

  /** Opens one of an extension's own pages in a normal tab and tags it with the extension id. */
  async openExtensionPage(
    url: string,
    extensionId: string,
    options: { fresh?: boolean } = {},
  ): Promise<number> {
    this.#requireConnected();
    if (options.fresh !== true) {
      const existing = this.listTabs().find(
        (tab) =>
          tab.kind === "extension_page" && tab.extensionId === extensionId && tab.url === url,
      );
      if (existing) return existing.tabId;
    }
    const page = await this.#context.newPage();
    const tabId = await this.#registerPage(page);
    const tab = this.#tabs.get(tabId);
    if (tab) {
      tab.kind = "extension_page";
      tab.extensionId = extensionId;
    }
    try {
      await page.goto(url);
    } catch (error) {
      await page.close().catch(() => undefined);
      await this.#removeTab(tabId);
      throw new BrowserUseError("INVALID_ARGUMENT", `Could not open ${url}`, {
        hint: "Check that the file exists inside the extension.",
        cause: error,
      });
    }
    if (tab) tab.title = await page.title().catch(() => "");
    this.#emitTabs();
    return tabId;
  }

  /** Installs extension operations; flips `capabilities.extensions` on. */
  setExtensionOps(ops: ExtensionOps): void {
    this.#extensions = ops;
  }

  /** Adds a DevTools panel, popup or extension page to the tab list. Returns its `tabId`. */
  registerSurface(init: SurfaceInit): number {
    this.#requireConnected();
    if (init.parentTabId !== undefined && !this.#tabs.has(init.parentTabId)) {
      throw new BrowserUseError(
        "TAB_NOT_CONNECTED",
        `Parent tab ${init.parentTabId} is not connected`,
      );
    }
    const tabId = ++this.#nextTabId;
    const onEvent = (event: { method: string; params?: object }): void => {
      this.#onPageEvent(tabId, event);
    };
    init.session.on("event", onEvent);
    this.#tabs.set(tabId, {
      session: init.session,
      surface: init,
      release: () => {
        init.session.off("event", onEvent);
      },
      title: "",
    });
    this.#emitTabs();
    return tabId;
  }

  /** Forgets a surface that is already gone (or being closed). Does not call `close()`. */
  async unregisterSurface(tabId: number): Promise<void> {
    if (this.#tabs.get(tabId)?.surface === undefined) return;
    await this.#removeTab(tabId);
  }

  isFileAccessAllowed(): Promise<boolean> {
    return Promise.resolve(true);
  }

  async sendCommand(
    tabId: number,
    method: string,
    params: JsonObject,
    timeoutMs: number,
  ): Promise<JsonValue> {
    this.#requireConnected();
    const tab = this.#tabs.get(tabId);
    if (!tab) throw new BrowserUseError("TAB_NOT_CONNECTED", `Tab ${tabId} is not connected`);
    const dialog = this.#dialogs.get(tabId);
    if (dialog && method !== "Page.handleJavaScriptDialog") throw dialogOpenError(dialog);
    let timeout: NodeJS.Timeout | undefined;
    let pendingCommands = this.#pendingCommands.get(tabId);
    if (!pendingCommands) {
      pendingCommands = new Set();
      this.#pendingCommands.set(tabId, pendingCommands);
    }
    let rejectForDialog: (error: BrowserUseError) => void = () => undefined;
    const dialogPromise = new Promise<never>((_, reject) => {
      rejectForDialog = (error) => {
        reject(error);
      };
    });
    const rejectCommand = (error: BrowserUseError): void => {
      rejectForDialog(error);
    };
    pendingCommands.add(rejectCommand);
    const timed = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        reject(new BrowserUseError("TIMEOUT", `CDP command ${method} timed out`));
      }, timeoutMs);
    });
    try {
      const result = await Promise.race([
        tab.session.send(method, params),
        timed,
        dialogPromise,
        this.#disconnected.then(() => {
          throw this.#disconnectedError();
        }),
      ]);
      const serialized = JSON.stringify(result);
      return jsonValueSchema.parse(JSON.parse(serialized));
    } catch (error) {
      if (!this.#connected) throw this.#disconnectedError();
      if (error instanceof BrowserUseError) throw error;
      throw new BrowserUseError("BRIDGE_DISCONNECTED", `CDP command ${method} failed`, {
        hint: "The launched browser may have exited. Restart the Browser Use daemon and try again.",
        cause: error,
      });
    } finally {
      if (timeout) clearTimeout(timeout);
      pendingCommands.delete(rejectCommand);
      if (pendingCommands.size === 0) this.#pendingCommands.delete(tabId);
    }
  }

  subscribe(tabId: number, listener: CdpEventListener): () => void {
    const tab = this.#tabs.get(tabId);
    if (!tab) return () => undefined;
    const callback = (event: { method: string; params?: object }): void => {
      listener(event.method, (event.params ?? {}) as JsonObject);
    };
    tab.session.on("event", callback);
    return () => {
      tab.session.off("event", callback);
    };
  }

  onTabsChanged(listener: (tabs: ConnectedTab[]) => void): () => void {
    this.#tabListeners.add(listener);
    return () => this.#tabListeners.delete(listener);
  }

  onTabRemoved(listener: (tabId: number) => void): () => void {
    this.#removedListeners.add(listener);
    return () => this.#removedListeners.delete(listener);
  }

  onDownloadsChanged(listener: (downloads: DownloadInfo[]) => void): () => void {
    this.#downloadListeners.add(listener);
    return () => this.#downloadListeners.delete(listener);
  }

  onDisconnected(listener: () => void): () => void {
    this.#disconnectListeners.add(listener);
    return () => {
      this.#disconnectListeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closePromise = (async () => {
      this.#markDisconnected();
      await this.cdp?.close().catch(() => undefined);
      await this.#context.close().catch(() => undefined);
      if (this.#guestProfileDir) {
        await this.#deps.removeGuestProfileDir(this.#guestProfileDir).catch(() => undefined);
      }
    })();
    return this.#closePromise;
  }

  async #registerPage(page: Page): Promise<number> {
    const previous = this.#pageIds.get(page);
    if (previous) return previous;
    const pending = (async () => {
      const session = await this.#context.newCDPSession(page);
      const tabId = ++this.#nextTabId;
      this.#tabs.set(tabId, {
        page,
        session: session,
        title: await page.title().catch(() => ""),
      });
      session.on("event", (event) => {
        this.#onPageEvent(tabId, event);
      });
      await session.send("Page.enable", {});
      // Playwright auto-dismisses dialogs unless a listener is registered; leave handling to the MCP tool.
      page.on("dialog", () => undefined);
      page.on("download", (download) => {
        void this.#trackDownload(download);
      });
      page.on("close", () => {
        void this.#removeTab(tabId);
      });
      this.#emitTabs();
      return tabId;
    })();
    this.#pageIds.set(page, pending);
    return pending;
  }

  async #trackDownload(download: Download): Promise<void> {
    const downloadId = ++this.#downloadSequence;
    const suggestedFilename = download
      .suggestedFilename()
      .replaceAll("\\", "/")
      .replaceAll("\0", "_");
    const safeFilename = basename(suggestedFilename) || "download";
    const filename = join(this.#downloadDir, `${downloadId}-${safeFilename}`);
    const initial: DownloadInfo = {
      downloadId,
      filename,
      url: download.url(),
      state: "in_progress",
      bytesReceived: 0,
      totalBytes: -1,
      sequence: downloadId,
    };
    this.#downloads.set(downloadId, initial);
    this.#emitDownloads();
    let failure = await download.failure().catch(() => "download failed");
    failure ??= await download
      .saveAs(filename)
      .then(() => null)
      .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    let bytesReceived = 0;
    if (!failure)
      bytesReceived = await stat(filename)
        .then((info) => info.size)
        .catch(() => 0);
    this.#downloads.set(downloadId, {
      ...initial,
      state: failure ? "interrupted" : "complete",
      bytesReceived,
      totalBytes: bytesReceived,
      filename,
      ...(failure ? { error: failure } : {}),
    });
    this.#emitDownloads();
  }

  #removeTab(tabId: number): Promise<void> {
    const inProgress = this.#removing.get(tabId);
    if (inProgress) return inProgress;
    if (!this.#tabs.has(tabId)) return Promise.resolve();
    // The tab leaves `#tabs` synchronously; the promise covers detaching and removing its surfaces.
    const removal = this.#finishRemoval(tabId).finally(() => {
      this.#removing.delete(tabId);
    });
    this.#removing.set(tabId, removal);
    return removal;
  }

  async #finishRemoval(tabId: number): Promise<void> {
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    tab.release?.();
    const error = new BrowserUseError(
      "BRIDGE_DISCONNECTED",
      `Tab ${tabId} closed while a command was pending`,
      { hint: "Open the tab again and retry the command." },
    );
    this.#rejectPendingCommands(tabId, error);
    this.#tabs.delete(tabId);
    this.#dialogs.delete(tabId);
    await tab.session.detach().catch(() => undefined);
    for (const listener of this.#removedListeners) listener(tabId);
    this.#emitTabs();
    // Surfaces die with the tab they were opened from.
    for (const [childId, child] of [...this.#tabs]) {
      if (child.surface?.parentTabId !== tabId) continue;
      await child.surface.close().catch(() => undefined);
      await this.#removeTab(childId);
    }
  }

  #emitTabs(): void {
    const tabs = this.listTabs();
    for (const listener of this.#tabListeners) listener(tabs);
  }

  #onPageEvent(tabId: number, event: { method: string; params?: object }): void {
    const params = (event.params ?? {}) as JsonObject;
    if (event.method === "Page.javascriptDialogOpening") {
      const parsed = pendingDialogSchema.safeParse({
        type: params.type,
        message: params.message ?? "",
        url: params.url ?? "",
        ...(typeof params.defaultPrompt === "string"
          ? { defaultPrompt: params.defaultPrompt }
          : {}),
      });
      if (parsed.success) {
        this.#dialogs.set(tabId, parsed.data);
        const error = dialogOpenError(parsed.data);
        for (const reject of this.#pendingCommands.get(tabId) ?? []) reject(error);
        this.#emitTabs();
      }
    } else if (event.method === "Page.javascriptDialogClosed" && this.#dialogs.delete(tabId)) {
      this.#emitTabs();
    }
  }

  #emitDownloads(): void {
    const downloads = this.listDownloads();
    for (const listener of this.#downloadListeners) listener(downloads);
  }

  #requireConnected(): void {
    if (!this.#connected) throw this.#disconnectedError();
  }

  #disconnectedError(): BrowserUseError {
    return new BrowserUseError("BRIDGE_DISCONNECTED", "The launched browser is not connected", {
      hint: "Check the daemon log, then restart the Browser Use daemon.",
    });
  }

  #rejectPendingCommands(tabId: number, error: BrowserUseError): void {
    for (const reject of this.#pendingCommands.get(tabId) ?? []) reject(error);
    this.#pendingCommands.delete(tabId);
  }

  #markDisconnected(): void {
    if (!this.#connected) return;
    this.#connected = false;
    this.#resolveDisconnected();
    for (const listener of this.#disconnectListeners) listener();
    for (const [tabId, tab] of this.#tabs) {
      this.#rejectPendingCommands(tabId, this.#disconnectedError());
      this.#tabs.delete(tabId);
      this.#dialogs.delete(tabId);
      tab.release?.();
      void tab.session.detach().catch(() => undefined);
      for (const listener of this.#removedListeners) listener(tabId);
    }
    this.#emitTabs();
  }
}
