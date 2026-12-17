import type { BrowserInfo, BrowserList } from "@browser-use/protocol";
import { describe, expect, it } from "vitest";
import { browserTools } from "../src/tools/browsers";
import { makeContext } from "./helpers/context";

const tool = (name: string) => {
  const found = browserTools.find((t) => t.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const parse = (output: { content: { type: string; text?: string }[] }) =>
  JSON.parse(output.content[0]?.text ?? "") as unknown;

const info: BrowserInfo = {
  browserId: "edge-1",
  kind: "launched",
  brand: "edge",
  name: "Microsoft Edge",
  headless: true,
  profile: "default",
  connected: true,
  tabCount: 0,
  capabilities: {
    cdp: true,
    downloads: true,
    dialogs: true,
    fileAccess: true,
    pointer: true,
    extensions: false,
  },
};

describe("browser management tools", () => {
  it("registers the three tools", () => {
    expect(browserTools.map((t) => t.name)).toEqual([
      "browser_launch",
      "browser_browsers",
      "browser_close_browser",
    ]);
  });

  it("browser_launch forwards brand, headless and profile with defaults", async () => {
    const seen: unknown[] = [];
    const ctx = makeContext({
      launchBrowser: (args) => {
        seen.push(args);
        return Promise.resolve(info);
      },
    });
    expect(parse(await tool("browser_launch").run(ctx, {}))).toEqual(info);
    await tool("browser_launch").run(ctx, { browser: "edge", headless: false, profile: "guest" });
    expect(seen).toEqual([
      { headless: true, profile: "default" },
      { brand: "edge", headless: false, profile: "guest" },
    ]);
  });

  it("browser_launch rejects unknown brands and profiles before launching", async () => {
    let launched = 0;
    const ctx = makeContext({
      launchBrowser: () => {
        launched += 1;
        return Promise.resolve(info);
      },
    });
    for (const args of [{ browser: "firefox" }, { profile: "work" }, { headless: "yes" }]) {
      const output = await tool("browser_launch").run(ctx, args);
      expect(output.isError, JSON.stringify(args)).toBe(true);
    }
    expect(launched).toBe(0);
  });

  it("browser_browsers returns the list", async () => {
    const list: BrowserList = {
      browsers: [info],
      installed: [{ brand: "edge", name: "Microsoft Edge" }],
      maxLaunched: 4,
    };
    const ctx = makeContext({ listBrowsers: () => Promise.resolve(list) });
    expect(parse(await tool("browser_browsers").run(ctx, {}))).toEqual(list);
  });

  it("browser_close_browser reports closed and validates the id", async () => {
    const seen: string[] = [];
    const ctx = makeContext({
      closeBrowser: (browserId) => {
        seen.push(browserId);
        return Promise.resolve();
      },
    });
    expect(parse(await tool("browser_close_browser").run(ctx, { browserId: "edge-1" }))).toEqual({
      browserId: "edge-1",
      closed: true,
    });
    expect((await tool("browser_close_browser").run(ctx, { browserId: "" })).isError).toBe(true);
    expect((await tool("browser_close_browser").run(ctx, {})).isError).toBe(true);
    expect(seen).toEqual(["edge-1"]);
  });
});
