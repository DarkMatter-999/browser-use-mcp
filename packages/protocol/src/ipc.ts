import { z } from "zod";
import { errorPayloadSchema } from "./errors";
import { jsonObjectSchema, jsonValueSchema } from "./json";
import { parseMessage } from "./parse";
import { PROTOCOL_VERSION } from "./version";
import { connectedTabSchema, downloadStateSchema, navigableUrl } from "./wire";

export const MAX_IPC_MESSAGE_BYTES = 8 * 1024 * 1024;

const protocolVersion = z.literal(PROTOCOL_VERSION);
const id = z.number().int().nonnegative();
const tabId = z.number().int().positive();
const subscriptionId = z.uuid();

export const browserModeSchema = z.enum(["extension", "headless", "auto"]);
export const actualBrowserModeSchema = z.enum(["extension", "headless"]);
export const browserProfileSchema = z.enum(["default", "guest"]);
export const browserConfigSchema = z.object({
  mode: browserModeSchema,
  profile: browserProfileSchema,
  executablePath: z.string().min(1).optional(),
  headless: z.boolean().optional(),
});
export type BrowserConfig = z.infer<typeof browserConfigSchema>;

export const effectiveBrowserConfigSchema = z.object({
  mode: actualBrowserModeSchema,
  profile: browserProfileSchema,
  executablePath: z.string().min(1).optional(),
  browserName: z.string().min(1).optional(),
  headless: z.boolean().optional(),
});
export type EffectiveBrowserConfig = z.infer<typeof effectiveBrowserConfigSchema>;

export const backendCapabilitiesSchema = z.object({
  cdp: z.boolean(),
  downloads: z.boolean(),
  dialogs: z.boolean(),
  fileAccess: z.boolean(),
  pointer: z.boolean(),
  extensions: z.boolean().default(false),
});
export type BackendCapabilities = z.infer<typeof backendCapabilitiesSchema>;

export const browserBrandSchema = z.enum(["chrome", "chromium", "edge", "brave", "custom"]);
export type BrowserBrand = z.infer<typeof browserBrandSchema>;

const browserId = z.string().min(1).max(64);

export const browserInfoSchema = z.object({
  browserId,
  kind: z.enum(["live", "launched"]),
  brand: browserBrandSchema.optional(),
  name: z.string().min(1).optional(),
  headless: z.boolean().optional(),
  profile: browserProfileSchema.optional(),
  connected: z.boolean(),
  tabCount: z.number().int().nonnegative(),
  capabilities: backendCapabilitiesSchema,
});
export type BrowserInfo = z.infer<typeof browserInfoSchema>;

export const installedBrowserSchema = z.object({ brand: browserBrandSchema, name: z.string() });
export type InstalledBrowser = z.infer<typeof installedBrowserSchema>;

export const browserListSchema = z.object({
  browsers: z.array(browserInfoSchema),
  installed: z.array(installedBrowserSchema),
  maxLaunched: z.number().int().nonnegative(),
});
export type BrowserList = z.infer<typeof browserListSchema>;

export const extensionInfoSchema = z.object({
  id: z.string().regex(/^[a-p]{32}$/),
  name: z.string(),
  version: z.string(),
  hasPopup: z.boolean(),
  hasOptionsPage: z.boolean(),
  hasDevtoolsPage: z.boolean(),
  siteAccessGranted: z.boolean(),
  /** Browser the extension is loaded in; set when more than one browser has extensions. */
  browser: browserId.optional(),
});
export type ExtensionInfo = z.infer<typeof extensionInfoSchema>;

export const downloadInfoSchema = z.object({
  downloadId: z.number().int().nonnegative(),
  filename: z.string(),
  url: z.string(),
  state: downloadStateSchema,
  bytesReceived: z.number().nonnegative(),
  totalBytes: z.number(),
  error: z.string().optional(),
  sequence: z.number().int().positive(),
});
export type DownloadInfo = z.infer<typeof downloadInfoSchema>;

export const daemonStatusSchema = z.object({
  daemonVersion: z.string().min(1),
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  paired: z.boolean(),
  extensionConnected: z.boolean(),
  tabs: z.array(connectedTabSchema),
  mode: actualBrowserModeSchema,
  requestedMode: browserModeSchema.default("extension"),
  profile: browserProfileSchema.default("default"),
  browserName: z.string().min(1).optional(),
  fallbackReason: z.string().min(1).optional(),
  browsers: z.array(browserInfoSchema).default([]),
  capabilities: backendCapabilitiesSchema.default({
    cdp: true,
    downloads: true,
    dialogs: true,
    fileAccess: true,
    pointer: true,
    extensions: false,
  }),
});
export type DaemonStatus = z.infer<typeof daemonStatusSchema>;

const ipcHelloSchema = z.object({
  type: z.literal("hello"),
  protocolVersion,
  clientVersion: z.string().min(1),
  browserConfig: browserConfigSchema.default({ mode: "extension", profile: "default" }),
});

export const ipcClientMessageSchema = z.discriminatedUnion("type", [
  ipcHelloSchema,
  z.object({ type: z.literal("status"), id }),
  z.object({ type: z.literal("listTabs"), id }),
  z.object({ type: z.literal("openTab"), id, url: navigableUrl, browser: browserId.optional() }),
  z.object({ type: z.literal("closeTab"), id, tabId }),
  z.object({
    type: z.literal("sendCommand"),
    id,
    tabId,
    method: z.string().min(1).max(128),
    params: jsonObjectSchema,
    timeoutMs: z.number().int().min(1).max(300_000),
  }),
  z.object({ type: z.literal("createPairingCode"), id }),
  z.object({ type: z.literal("resetToken"), id }),
  z.object({ type: z.literal("shutdown"), id }),
  z.object({ type: z.literal("listDownloads"), id }),
  z.object({ type: z.literal("fileAccess"), id, tabId: tabId.optional() }),
  z.object({ type: z.literal("listExtensions"), id }),
  z.object({
    type: z.literal("openDevTools"),
    id,
    tabId,
    panel: z.string().min(1).max(200).optional(),
  }),
  z.object({
    type: z.literal("openExtension"),
    id,
    extensionId: z.string().regex(/^[a-p]{32}$/),
    kind: z.enum(["popup", "options", "page"]),
    path: z.string().max(500).optional(),
    tabId: tabId.optional(),
    browser: browserId.optional(),
  }),
  z.object({ type: z.literal("listBrowsers"), id }),
  z.object({
    type: z.literal("launchBrowser"),
    id,
    brand: browserBrandSchema.optional(),
    headless: z.boolean().optional(),
    profile: browserProfileSchema.optional(),
  }),
  z.object({ type: z.literal("closeBrowser"), id, browserId }),
  z.object({ type: z.literal("subscribe"), subscriptionId, tabId }),
  z.object({ type: z.literal("subscribeRemoval"), subscriptionId }),
  z.object({ type: z.literal("unsubscribe"), subscriptionId }),
]);

export type IpcClientMessage = z.infer<typeof ipcClientMessageSchema>;

export const ipcServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("helloAck"),
    protocolVersion,
    daemonVersion: z.string().min(1),
    effectiveBrowserConfig: effectiveBrowserConfigSchema.default({
      mode: "extension",
      profile: "default",
    }),
    error: errorPayloadSchema.optional(),
  }),
  z.object({ type: z.literal("result"), id, value: jsonValueSchema }),
  z.object({ type: z.literal("failure"), id, error: errorPayloadSchema }),
  z.object({
    type: z.literal("event"),
    subscriptionId,
    method: z.string().min(1).max(128),
    params: jsonObjectSchema,
  }),
  z.object({ type: z.literal("tabsChanged"), tabs: z.array(connectedTabSchema) }),
  z.object({ type: z.literal("downloadsChanged"), downloads: z.array(downloadInfoSchema) }),
  z.object({ type: z.literal("tabRemoved"), subscriptionId, tabId }),
]);

export type IpcServerMessage = z.infer<typeof ipcServerMessageSchema>;

export function parseIpcClientMessage(line: string): IpcClientMessage {
  return parseMessage(ipcClientMessageSchema, line, {
    label: "IPC client",
    maxBytes: MAX_IPC_MESSAGE_BYTES,
    versionKey: "protocolVersion",
  });
}

export function parseIpcServerMessage(line: string): IpcServerMessage {
  return parseMessage(ipcServerMessageSchema, line, {
    label: "IPC daemon",
    maxBytes: MAX_IPC_MESSAGE_BYTES,
    versionKey: "protocolVersion",
  });
}

export function serializeIpcMessage(message: IpcClientMessage | IpcServerMessage): string {
  return `${JSON.stringify(message)}\n`;
}
