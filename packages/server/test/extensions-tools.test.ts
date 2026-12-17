import type { ExtensionInfo } from "@browser-use/protocol";
import { describe, expect, it } from "vitest";
import { extensionTools } from "../src/tools/extensions";
import { makeContext } from "./helpers/context";

const ID = "abcdefghijklmnopabcdefghijklmnop";
const info: ExtensionInfo = {
  id: ID,
  name: "Thing",
  version: "1.0.0",
  hasPopup: true,
  hasOptionsPage: false,
  hasDevtoolsPage: true,
  siteAccessGranted: false,
};

function tool(name: string) {
  const found = extensionTools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

function supported(overrides: Parameters<typeof makeContext>[0] = {}) {
  const base = makeContext();
  return makeContext({
    status: async () => ({
      ...(await base.status()),
      mode: "headless",
      capabilities: {
        cdp: true,
        downloads: true,
        dialogs: true,
        fileAccess: true,
        pointer: true,
        extensions: true,
      },
    }),
    ...overrides,
  });
}

function parse(text: string): unknown {
  return JSON.parse(text);
}

const text = (output: { content: { type: string; text?: string }[] }): string =>
  output.content.find((item) => item.type === "text")?.text ?? "";

describe("extension tools", () => {
  it("defines the three tools and says they are launch mode only", () => {
    expect(extensionTools.map((item) => item.name)).toEqual([
      "browser_extensions",
      "browser_devtools_open",
      "browser_extension_open",
    ]);
    for (const item of extensionTools) expect(item.description).toMatch(/launch mode/i);
  });

  it("browser_extensions returns the extension list", async () => {
    const ctx = supported({ listExtensions: () => Promise.resolve([info]) });
    const output = await tool("browser_extensions").run(ctx, {});
    expect(output.isError).not.toBe(true);
    expect(parse(text(output))).toEqual([info]);
  });

  it("browser_devtools_open passes the tab and panel and returns the new tab id", async () => {
    const seen: unknown[] = [];
    const ctx = supported({
      openDevTools: (tabId, panel) => {
        seen.push([tabId, panel]);
        return Promise.resolve(42);
      },
    });
    const output = await tool("browser_devtools_open").run(ctx, { tabId: 3, panel: "Elements" });
    expect(parse(text(output))).toEqual({ tabId: 42 });
    expect(seen).toEqual([[3, "Elements"]]);
    await tool("browser_devtools_open").run(ctx, { tabId: 3 });
    expect(seen[1]).toEqual([3, undefined]);
  });

  it("browser_extension_open passes its arguments through unchanged", async () => {
    const seen: unknown[] = [];
    const ctx = supported({
      openExtension: (args) => {
        seen.push(args);
        return Promise.resolve(9);
      },
    });
    const run = (args: Record<string, unknown>) => tool("browser_extension_open").run(ctx, args);
    expect(parse(text(await run({ extensionId: ID, kind: "popup", tabId: 2 })))).toEqual({
      tabId: 9,
    });
    await run({ extensionId: ID, kind: "page", path: "a/b.html" });
    await run({ extensionId: ID, kind: "options" });
    expect(seen).toEqual([
      { extensionId: ID, kind: "popup", tabId: 2 },
      { extensionId: ID, kind: "page", path: "a/b.html" },
      { extensionId: ID, kind: "options" },
    ]);
  });

  it("browser_extension_open forwards browser", async () => {
    const seen: unknown[] = [];
    const ctx = supported({
      openExtension: (args) => {
        seen.push(args);
        return Promise.resolve(9);
      },
    });
    await tool("browser_extension_open").run(ctx, {
      extensionId: ID,
      kind: "options",
      browser: "edge-1",
    });
    expect(seen).toEqual([{ extensionId: ID, kind: "options", browser: "edge-1" }]);
  });

  it("rejects bad arguments before touching the context", async () => {
    let touched = 0;
    const ctx = supported({
      status: () => {
        touched += 1;
        return Promise.reject(new Error("must not be called"));
      },
      openExtension: () => {
        touched += 1;
        return Promise.resolve(1);
      },
      openDevTools: () => {
        touched += 1;
        return Promise.resolve(1);
      },
    });
    const bad: [string, Record<string, unknown>][] = [
      ["browser_extension_open", { extensionId: ID, kind: "page" }],
      ["browser_extension_open", { extensionId: ID, kind: "popup", path: "x.html" }],
      ["browser_extension_open", { extensionId: "not-an-id", kind: "popup" }],
      ["browser_extension_open", { extensionId: ID, kind: "window" }],
      ["browser_extension_open", { extensionId: ID, kind: "page", path: "x".repeat(501) }],
      ["browser_devtools_open", {}],
      ["browser_devtools_open", { tabId: -1 }],
      ["browser_devtools_open", { tabId: 1, panel: "" }],
    ];
    for (const [name, args] of bad) {
      const output = await tool(name).run(ctx, args);
      expect(output.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(text(output)).toContain("INVALID_ARGUMENT");
    }
    expect(touched).toBe(0);
  });

  it("returns UNSUPPORTED_CAPABILITY with the setup hint when extension control is unavailable", async () => {
    const ctx = makeContext({
      listExtensions: () => Promise.reject(new Error("must not be called")),
      openDevTools: () => Promise.reject(new Error("must not be called")),
      openExtension: () => Promise.reject(new Error("must not be called")),
    });
    const calls: [string, Record<string, unknown>][] = [
      ["browser_extensions", {}],
      ["browser_devtools_open", { tabId: 1 }],
      ["browser_extension_open", { extensionId: ID, kind: "options" }],
    ];
    for (const [name, args] of calls) {
      const output = await tool(name).run(ctx, args);
      expect(output.isError).toBe(true);
      expect(text(output)).toContain("UNSUPPORTED_CAPABILITY");
      expect(text(output)).toContain("extensions add");
    }
  });

  it("passes daemon errors through", async () => {
    const { BrowserUseError } = await import("@browser-use/protocol");
    const ctx = supported({
      openDevTools: () =>
        Promise.reject(new BrowserUseError("INVALID_ARGUMENT", "No DevTools panel")),
    });
    const output = await tool("browser_devtools_open").run(ctx, { tabId: 1, panel: "X" });
    expect(output.isError).toBe(true);
    expect(text(output)).toContain("No DevTools panel");
  });
});
