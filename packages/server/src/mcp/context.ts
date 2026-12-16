import type {
  ConnectedTab,
  DaemonStatus,
  DownloadInfo,
  ExtensionInfo,
  JsonObject,
  JsonValue,
} from "@browser-use/protocol";
import type { Pointer } from "../pointer/types";
import type { RefStore } from "../refs/types";

export type CdpListener = (method: string, params: JsonObject) => void;

export interface DaemonApi {
  listTabs(): ConnectedTab[];
  status(): Promise<DaemonStatus>;
  openTab(url: string): Promise<number>;
  closeTab(tabId: number): Promise<void>;
  isFileAccessAllowed(): Promise<boolean>;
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
  }): Promise<number>;
  subscribe(tabId: number, listener: CdpListener): () => void;
  onTabRemoved(listener: (tabId: number) => void): () => void;
}

export interface ToolContext extends DaemonApi {
  refs: RefStore;
  pointer: Pointer;
}
