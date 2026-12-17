import type {
  BrowserBrand,
  BrowserInfo,
  BrowserList,
  ConnectedTab,
  DaemonStatus,
  DownloadInfo,
  ExtensionInfo,
  JsonObject,
  JsonValue,
} from "@browser-use/protocol";
import type { BrowserProfile } from "../config";
import type { Pointer } from "../pointer/types";
import type { RefStore } from "../refs/types";

export type CdpListener = (method: string, params: JsonObject) => void;

export interface DaemonApi {
  listTabs(): ConnectedTab[];
  status(): Promise<DaemonStatus>;
  openTab(url: string, browser?: string): Promise<number>;
  closeTab(tabId: number): Promise<void>;
  isFileAccessAllowed(tabId?: number): Promise<boolean>;
  sendCommand(
    tabId: number,
    method: string,
    params: JsonObject,
    timeoutMs?: number,
  ): Promise<JsonValue>;
  listDownloads(): Promise<DownloadInfo[]>;
  /** Extension control: launch mode only. */
  listExtensions(): Promise<ExtensionInfo[]>;
  openDevTools(tabId: number, panel?: string): Promise<number>;
  openExtension(args: {
    extensionId: string;
    kind: "popup" | "options" | "page";
    path?: string;
    tabId?: number;
    browser?: string;
  }): Promise<number>;
  /** Multi-browser: list, launch and close the browsers the daemon controls. */
  listBrowsers(): Promise<BrowserList>;
  launchBrowser(args: {
    brand?: BrowserBrand;
    headless?: boolean;
    profile?: BrowserProfile;
  }): Promise<BrowserInfo>;
  closeBrowser(browserId: string): Promise<void>;
  subscribe(tabId: number, listener: CdpListener): () => void;
  onTabRemoved(listener: (tabId: number) => void): () => void;
}

export interface ToolContext extends DaemonApi {
  refs: RefStore;
  pointer: Pointer;
}
