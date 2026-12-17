import { describe, expect, it } from "vitest";
import { createToolContext } from "../src/mcp/create-context";
import { NullPointer } from "../src/pointer/null-pointer";
import { OverlayPointer } from "../src/pointer/overlay-pointer";
import { makeContext } from "./helpers/context";

describe("createToolContext", () => {
  it("wires the pointer by flag and gives each context its own RefStore", () => {
    const api = makeContext();
    const on = createToolContext(api, { pointer: true });
    const off = createToolContext(api, { pointer: false });
    expect(on.pointer).toBeInstanceOf(OverlayPointer);
    expect(off.pointer).toBeInstanceOf(NullPointer);
    expect(on.refs).not.toBe(off.refs);
  });

  it("delegates daemon calls", async () => {
    const api = makeContext({ openTab: () => Promise.resolve(9) });
    expect(await createToolContext(api, { pointer: false }).openTab("https://x/")).toBe(9);
  });

  it("forwards browser arguments to the daemon api", async () => {
    const seen: unknown[] = [];
    const api = makeContext({
      openTab: (url, browser) => {
        seen.push(["openTab", url, browser]);
        return Promise.resolve(1);
      },
      isFileAccessAllowed: (tabId) => {
        seen.push(["fileAccess", tabId]);
        return Promise.resolve(true);
      },
      openExtension: (args) => {
        seen.push(["openExtension", args]);
        return Promise.resolve(2);
      },
      launchBrowser: (args) => {
        seen.push(["launch", args]);
        return Promise.reject(new Error("stop"));
      },
      closeBrowser: (browserId) => {
        seen.push(["close", browserId]);
        return Promise.resolve();
      },
      listBrowsers: () => {
        seen.push(["list"]);
        return Promise.resolve({ browsers: [], installed: [], maxLaunched: 4 });
      },
    });
    const ctx = createToolContext(api, { pointer: false });
    await ctx.openTab("https://x/", "edge-1");
    await ctx.isFileAccessAllowed(7);
    await ctx.openExtension({ extensionId: "a".repeat(32), kind: "options", browser: "edge-1" });
    await expect(ctx.launchBrowser({ brand: "edge" })).rejects.toThrow("stop");
    await ctx.closeBrowser("edge-1");
    await ctx.listBrowsers();
    expect(seen).toEqual([
      ["openTab", "https://x/", "edge-1"],
      ["fileAccess", 7],
      ["openExtension", { extensionId: "a".repeat(32), kind: "options", browser: "edge-1" }],
      ["launch", { brand: "edge" }],
      ["close", "edge-1"],
      ["list"],
    ]);
  });
});
