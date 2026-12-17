import { browserBrandSchema } from "@browser-use/protocol";
import { z } from "zod";
import { defineTool } from "../mcp/define-tool";
import { jsonResult } from "../mcp/format";

export const browserTools = [
  defineTool({
    name: "browser_launch",
    title: "Launch browser",
    description:
      'Launch another browser that Browser Use then controls, alongside the ones already running (headless and headed browsers can run together, and next to the live browser connected through the extension). Headless by default. Pass `browser` as a brand listed under `installed` by browser_browsers; omit it for the default brand. `profile: "guest"` uses a throwaway profile, while "default" uses that brand\'s persistent profile (only one running browser per profile). Returns the new browser id: pass it as `browser` to browser_open_tab. The number of launched browsers is limited (BROWSER_USE_MAX_BROWSERS). Launched browsers close after the last MCP client leaves, or with browser_close_browser.',
    inputShape: {
      browser: browserBrandSchema
        .optional()
        .describe("Brand from browser_browsers `installed`; omit for the default"),
      headless: z.boolean().default(true).describe("Run without a window (default true)"),
      profile: z
        .enum(["default", "guest"])
        .default("default")
        .describe('"default" keeps logins and cookies; "guest" is throwaway'),
    },
    handler: async (ctx, { browser, headless, profile }) =>
      jsonResult(
        await ctx.launchBrowser({
          ...(browser === undefined ? {} : { brand: browser }),
          headless,
          profile,
        }),
      ),
  }),
  defineTool({
    name: "browser_browsers",
    title: "List browsers",
    description:
      "List the browsers Browser Use controls (the live browser connected through the extension, and any launched ones) with id, kind, mode, tab count and capabilities, plus the installed browser brands you can launch and the launch limit.",
    inputShape: {},
    handler: async (ctx) => jsonResult(await ctx.listBrowsers()),
  }),
  defineTool({
    name: "browser_close_browser",
    title: "Close browser",
    description:
      "Close a browser started with browser_launch, by id (from browser_browsers), and every tab in it. The live browser connected through the extension cannot be closed here (disconnect it from the extension instead), and neither can the browser the daemon started with.",
    inputShape: {
      browserId: z.string().min(1).max(64).describe("Browser id from browser_browsers"),
    },
    handler: async (ctx, { browserId }) => {
      await ctx.closeBrowser(browserId);
      return jsonResult({ browserId, closed: true });
    },
  }),
];
