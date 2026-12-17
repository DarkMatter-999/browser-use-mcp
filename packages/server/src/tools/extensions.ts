import { BrowserUseError } from "@browser-use/protocol";
import { z } from "zod";
import type { ToolContext } from "../mcp/context";
import { defineTool } from "../mcp/define-tool";
import { jsonResult } from "../mcp/format";
import { tabIdField } from "./schema";

/** Extension control only exists when the daemon launched its own browser with extensions loaded. */
async function requireExtensionControl(ctx: ToolContext): Promise<void> {
  const status = await ctx.status();
  if (status.capabilities.extensions) return;
  throw new BrowserUseError("UNSUPPORTED_CAPABILITY", "Extension control is not available", {
    hint: "Extension control needs launch mode (BROWSER_USE_MODE=headless) with BROWSER_USE_PROFILE=default and at least one enabled extension; see `browseruse-mcp extensions add`.",
  });
}

export const extensionTools = [
  defineTool({
    name: "browser_extensions",
    title: "List extensions",
    description:
      "List the browser extensions loaded into the Browser Use browser, with id, name, version and what each offers (popup, options page, DevTools panel). Launch mode only: not available when Browser Use controls your own browser through its extension.",
    inputShape: {},
    handler: async (ctx) => {
      await requireExtensionControl(ctx);
      return jsonResult(await ctx.listExtensions());
    },
  }),
  defineTool({
    name: "browser_devtools_open",
    title: "Open DevTools",
    description:
      "Open DevTools for a page tab. With `panel` (the panel's name as DevTools shows it, e.g. an extension's panel), returns a new tab id for that panel; use the normal browser_snapshot, browser_click, browser_type and browser_screenshot tools on it. Without `panel`, returns the DevTools window itself. Asking again for the same tab and panel returns the same tab id. Launch mode only.",
    inputShape: {
      tabId: tabIdField.describe("Page tab id from browser_tabs"),
      panel: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe('Panel name, e.g. "Elements" or an extension panel'),
    },
    handler: async (ctx, { tabId, panel }) => {
      await requireExtensionControl(ctx);
      return jsonResult({ tabId: await ctx.openDevTools(tabId, panel) });
    },
  }),
  defineTool({
    name: "browser_extension_open",
    title: "Open extension page",
    description:
      'Open an extension\'s popup, options page, or another of its pages, and return a tab id to use with the normal browser_* tools. kind "popup" opens the toolbar popup (pass `tabId` to open it for that page); "options" opens its options page; "page" opens `path` inside the extension. Launch mode only.',
    inputShape: {
      extensionId: z
        .string()
        .regex(/^[a-p]{32}$/)
        .describe("Extension id from browser_extensions"),
      kind: z.enum(["popup", "options", "page"]),
      path: z
        .string()
        .max(500)
        .optional()
        .describe('Relative path inside the extension, only for kind "page", e.g. "panel.html"'),
      tabId: tabIdField.optional().describe('Page tab to open the popup for (kind "popup")'),
      browser: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe(
          "Browser id from browser_browsers. Needed only when several browsers have extensions and no tabId says which.",
        ),
    },
    handler: async (ctx, { extensionId, kind, path, tabId, browser }) => {
      if (kind === "page" && path === undefined) {
        throw new BrowserUseError("INVALID_ARGUMENT", 'kind "page" needs a path', {
          hint: 'Pass a path inside the extension, e.g. "panel.html".',
        });
      }
      if (kind !== "page" && path !== undefined) {
        throw new BrowserUseError("INVALID_ARGUMENT", 'path is only used with kind "page"');
      }
      await requireExtensionControl(ctx);
      return jsonResult({
        tabId: await ctx.openExtension({
          extensionId,
          kind,
          ...(path === undefined ? {} : { path }),
          ...(tabId === undefined ? {} : { tabId }),
          ...(browser === undefined ? {} : { browser }),
        }),
      });
    },
  }),
];
