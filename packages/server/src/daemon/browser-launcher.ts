import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { type BrowserBrand, BrowserUseError, type InstalledBrowser } from "@browser-use/protocol";
import { type BrowserProfile, type Paths, resolveLaunchProfileDir } from "../config";
import type { LoadedExtension } from "../extensions/store";
import type {
  BrowserBackend,
  BrowserCatalog,
  LaunchedBrowser,
  ResolvedLaunchRequest,
} from "./backend";
import {
  brandOf,
  type DiscoveredBrowser,
  discoverBrowser,
  discoverBrowsers,
} from "./browser-discovery";
import type { LaunchBackendOptions } from "./launch-backend";

/** A headed browser needs a display server; Windows and macOS always have one. */
export function hasDisplay(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform !== "linux") return true;
  return Boolean(env.DISPLAY) || Boolean(env.WAYLAND_DISPLAY);
}

export interface BrowserCatalogWithLookup extends BrowserCatalog {
  find(brand: BrowserBrand): Promise<DiscoveredBrowser | undefined>;
}

export function createBrowserCatalog(
  deps: {
    discoverAll?: () => Promise<DiscoveredBrowser[]>;
    discoverDefault?: () => Promise<DiscoveredBrowser>;
  } = {},
): BrowserCatalogWithLookup {
  const discoverAll = deps.discoverAll ?? (() => discoverBrowsers());
  const discoverDefault = deps.discoverDefault ?? (() => discoverBrowser());
  return {
    async installed(): Promise<InstalledBrowser[]> {
      return (await discoverAll()).map((browser) => ({
        brand: brandOf(browser),
        name: browser.browserName,
      }));
    },
    async defaultBrand(): Promise<BrowserBrand | undefined> {
      try {
        return brandOf(await discoverDefault());
      } catch {
        return undefined;
      }
    },
    async find(brand: BrowserBrand): Promise<DiscoveredBrowser | undefined> {
      return (await discoverAll()).find((browser) => brandOf(browser) === brand);
    },
  };
}

export interface BrowserLauncherDeps {
  paths: Paths;
  catalog: BrowserCatalogWithLookup;
  loadExtensions(profile: BrowserProfile): Promise<LoadedExtension[]>;
  create(options: LaunchBackendOptions): Promise<BrowserBackend>;
  /** Creates a missing parent directory (e.g. `<home>/profiles`) with owner-only access. */
  ensureDirectory?: (path: string) => Promise<void>;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

export function createBrowserLauncher(
  deps: BrowserLauncherDeps,
): (request: ResolvedLaunchRequest) => Promise<LaunchedBrowser> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const ensureDirectory = deps.ensureDirectory ?? ensurePrivateDirectory;
  const { join, dirname } = platform === "win32" ? win32 : posix;
  return async (request) => {
    if (!request.headless && !hasDisplay(platform, env)) {
      throw new BrowserUseError(
        "UNSUPPORTED_CAPABILITY",
        "No display is available for a visible browser",
        {
          hint: "Set DISPLAY or WAYLAND_DISPLAY for the daemon, or launch with headless true.",
        },
      );
    }
    const browser = await deps.catalog.find(request.brand);
    if (!browser) {
      throw new BrowserUseError("INVALID_ARGUMENT", `Browser "${request.brand}" is not installed`);
    }
    const defaultBrand = (await deps.catalog.defaultBrand()) ?? request.brand;
    const profileDir = resolveLaunchProfileDir(deps.paths, request.brand, defaultBrand, platform);
    // The launch backend needs the profile's parent (a guest profile is made inside it): make it.
    await ensureDirectory(dirname(profileDir));
    const backend = await deps.create({
      profile: request.profile,
      profileDir,
      browser,
      headless: request.headless,
      extensions: await deps.loadExtensions(request.profile),
      // Backends number their files from 1, so browsers sharing a directory would overwrite each other.
      downloadDir: join(deps.paths.home, "downloads", randomUUID()),
    });
    return { backend, brand: request.brand, name: browser.browserName };
  };
}
