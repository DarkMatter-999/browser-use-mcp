import type {
  BackendCapabilities,
  ConnectedTab,
  DownloadInfo,
  ExtensionInfo,
  JsonObject,
  JsonValue,
} from "@browser-use/protocol";

export type CdpEventListener = (method: string, params: JsonObject) => void;

export interface ExtensionOps {
  listExtensions(): Promise<ExtensionInfo[]>;
  /** Opens (or reuses) DevTools for a controlled tab and returns the surface's tabId. */
  openDevTools(tabId: number, panel?: string): Promise<number>;
  /** Opens a popup, options page or extension page and returns the surface's tabId. */
  openExtension(args: {
    extensionId: string;
    kind: "popup" | "options" | "page";
    path?: string;
    tabId?: number;
    /** Browser to open it in; used by the multi-browser router, ignored by a single backend. */
    browser?: string;
  }): Promise<number>;
}

export interface BrowserBackend {
  readonly kind: "extension" | "headless";
  readonly capabilities: BackendCapabilities;
  readonly browserName?: string;
  /** Present only when extension control is available (launch mode with enabled extensions). */
  readonly extensions?: ExtensionOps;
  /** Fires once when the browser goes away (crash, window closed, or close()). Launch backends only. */
  onDisconnected?(listener: () => void): () => void;
  /** Release resources owned by this backend. ExtensionBackend does not own the bridge. */
  close(): Promise<void>;
  isConnected(): boolean;
  listTabs(): ConnectedTab[];
  listDownloads(): DownloadInfo[];
  openTab(url: string): Promise<number>;
  closeTab(tabId: number): Promise<void>;
  /** `tabId` lets the multi-browser router pick the browser; single backends ignore it. */
  isFileAccessAllowed(tabId?: number): Promise<boolean>;
  sendCommand(
    tabId: number,
    method: string,
    params: JsonObject,
    timeoutMs: number,
  ): Promise<JsonValue>;
  subscribe(tabId: number, listener: CdpEventListener): () => void;
  onTabsChanged(listener: (tabs: ConnectedTab[]) => void): () => void;
  onTabRemoved(listener: (tabId: number) => void): () => void;
  onDownloadsChanged(listener: (downloads: DownloadInfo[]) => void): () => void;
}
