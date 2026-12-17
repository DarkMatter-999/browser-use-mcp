import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { BrowserUseError } from "@browser-use/protocol";
import pkg from "../../package.json" with { type: "json" };
import { canConnect, isPipe } from "../client/ensure-daemon";
import {
  type BrowserConfig,
  type BrowserProfile,
  resolveBrowserConfig,
  resolveExtensionId,
  resolveExtensionsDir,
  resolveMaxBrowsers,
  resolvePaths,
  resolvePort,
  resolveProfileDir,
} from "../config";
import type { BrowserBackend } from "./backend";
import { BridgeServer } from "./bridge-server";
import { brandOf } from "./browser-discovery";
import { createBrowserCatalog, createBrowserLauncher } from "./browser-launcher";
import { BrowserRouter, type RouterBrowser } from "./browser-router";
import { LaunchedBrowserReaper } from "./launched-reaper";
import { LaunchBackend } from "./launch-backend";
import { ExtensionBackend } from "./extension-backend";
import { IdleMonitor } from "./idle-monitor";
import { IpcServer } from "./ipc-server";
import { ExtensionStore, type LoadedExtension } from "../extensions/store";
import { createLogger, type Logger } from "./log";
import { ensurePrivateHome } from "./private-home";
import { initializeBrowserBackend } from "./select-backend";
import {
  FailureLimiter,
  loadOrCreateToken,
  PairingCodes,
  resetToken,
  tokensEqual,
} from "./token-store";

const IDLE_MS = 15 * 60_000;

/** Enabled extensions to load into the launched browser (none for the guest profile). */
export async function loadLaunchExtensions(
  extensionsDir: string,
  profile: BrowserProfile,
  log: Pick<Logger, "info" | "error">,
): Promise<LoadedExtension[]> {
  let loaded: LoadedExtension[];
  try {
    loaded = await new ExtensionStore(extensionsDir).loaded();
  } catch (error) {
    // A damaged index must not stop the browser from starting.
    const message = error instanceof Error ? error.message : String(error);
    await log.error(`extensions disabled: ${message}`);
    return [];
  }
  if (profile === "guest") {
    if (loaded.length > 0) await log.info("extensions ignored: guest profile");
    return [];
  }
  return loaded;
}

/** The browser the daemon started with: the live extension peer, or the launched `<brand>-1`. */
export function primaryBrowser(backend: BrowserBackend, config: BrowserConfig): RouterBrowser {
  if (backend.kind === "extension") return { browserId: "live", kind: "live", backend };
  const brand = brandOf({ executablePath: "", browserName: backend.browserName ?? "" });
  return {
    browserId: `${brand}-1`,
    kind: "launched",
    backend,
    brand,
    headless: config.headless ?? true,
    profile: config.profile,
  };
}

export async function runDaemon(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const paths = resolvePaths(env);
  await ensurePrivateHome(paths.home);
  const log = createLogger(paths.logFile);
  const port = resolvePort(env);
  const browserConfig = resolveBrowserConfig(env);
  // Validated up front, like the port, so a bad value fails before a browser is started.
  const maxBrowsers = resolveMaxBrowsers(env);
  let token = await loadOrCreateToken(paths);
  const pairing = new PairingCodes();
  const limiter = new FailureLimiter();
  let shuttingDown = false;
  let selection: Awaited<ReturnType<typeof initializeBrowserBackend>> | undefined;
  let ipc: IpcServer | undefined;
  let router: BrowserRouter | undefined;
  let reaper: LaunchedBrowserReaper | undefined;
  let extensionBridge: BridgeServer | undefined;
  const idle = new IdleMonitor({
    idleMs: IDLE_MS,
    isBusy: () => (ipc?.clientCount ?? 0) > 0 || (router?.listTabs().length ?? 0) > 0,
    onIdle: () => void shutdown(0),
  });

  async function shutdown(code = 0): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    idle.stop();
    reaper?.dispose();
    await ipc?.close();
    await router?.close();
    await selection?.close();
    await log.info("daemon stopped");
    process.exit(code);
  }

  if (await canConnect(paths.ipcEndpoint)) {
    await log.info("another daemon is already running; exiting");
    return;
  }
  try {
    if (!isPipe(paths.ipcEndpoint)) await unlink(paths.ipcEndpoint).catch(() => undefined);
    selection = await initializeBrowserBackend(browserConfig, {
      createBridge: () => {
        extensionBridge = new BridgeServer({
          port,
          extensionId: resolveExtensionId(env),
          daemonVersion: pkg.version,
          auth: {
            verifyToken: (candidate) => tokensEqual(candidate, token),
            consumePairingCode: (code) => (pairing.consume(code) ? token : undefined),
            limiter,
          },
          log,
        });
        return extensionBridge;
      },
      createExtensionBackend: (bridge) => new ExtensionBackend(bridge as BridgeServer),
      createLaunchBackend: async () =>
        LaunchBackend.create({
          profile: browserConfig.profile,
          headless: browserConfig.headless ?? true,
          extensions: await loadLaunchExtensions(
            resolveExtensionsDir(paths),
            browserConfig.profile,
            log,
          ),
          profileDir: resolveProfileDir(paths, "default") ?? join(paths.home, "profile"),
          ...(browserConfig.executablePath === undefined
            ? {}
            : { executablePath: browserConfig.executablePath }),
          downloadDir: join(paths.home, "downloads"),
        }),
    });
    if (selection.fallbackReason) await log.info(selection.fallbackReason);
    const catalog = createBrowserCatalog();
    router = new BrowserRouter(primaryBrowser(selection.backend, browserConfig), {
      maxLaunched: maxBrowsers,
      catalog,
      launch: createBrowserLauncher({
        paths,
        catalog,
        loadExtensions: (profile) =>
          loadLaunchExtensions(resolveExtensionsDir(paths), profile, log),
        create: (options) => LaunchBackend.create(options),
      }),
    });
    const activeRouter = router;
    reaper = new LaunchedBrowserReaper({
      close: () => activeRouter.closeRuntimeBrowsers(),
      onError: (error) => {
        void log.error(`closing launched browsers failed: ${String(error)}`);
      },
    });
    const activeReaper = reaper;
    ipc = new IpcServer({
      backend: router,
      browsers: router,
      onClientsChanged: (count) => {
        activeReaper.clientsChanged(count);
      },
      browserConfig,
      ...(selection.fallbackReason === undefined
        ? {}
        : { fallbackReason: selection.fallbackReason }),
      pairing,
      daemonVersion: pkg.version,
      port,
      rotateToken: async () => {
        token = await resetToken(paths);
        extensionBridge?.disconnectPeer();
      },
      onShutdown: () => void shutdown(0),
      log,
    });
    await ipc.listen(paths.ipcEndpoint);
  } catch (error) {
    const message =
      error instanceof BrowserUseError ? `${error.message} (${error.hint ?? ""})` : String(error);
    await log.error(`failed to start: ${message}`);
    await ipc?.close().catch(() => undefined);
    await selection?.close().catch(() => undefined);
    process.exit(1);
  }

  idle.start();
  process.once("SIGINT", () => void shutdown(0));
  process.once("SIGTERM", () => void shutdown(0));
  process.on("uncaughtException", (error) => {
    void log.error(error.stack ?? String(error)).then(() => shutdown(1));
  });
  process.on("unhandledRejection", (reason) => {
    void log.error(`unhandled rejection: ${String(reason)}`);
  });
  await log.info(`daemon ${pkg.version} listening: ipc=${paths.ipcEndpoint} ws=127.0.0.1:${port}`);
}
