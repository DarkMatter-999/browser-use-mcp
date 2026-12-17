import { join } from "node:path";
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
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export function createBrowserLauncher(
  deps: BrowserLauncherDeps,
): (request: ResolvedLaunchRequest) => Promise<LaunchedBrowser> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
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
    const backend = await deps.create({
      profile: request.profile,
      profileDir: resolveLaunchProfileDir(deps.paths, request.brand, defaultBrand, platform),
      browser,
      headless: request.headless,
      extensions: await deps.loadExtensions(request.profile),
      downloadDir: join(deps.paths.home, "downloads"),
    });
    return { backend, brand: request.brand, name: browser.browserName };
  };
}
