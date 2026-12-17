import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertBuilt,
  chromeBin,
  cli,
  cliPath,
  type FixtureServer,
  freePort,
  startFixtureServer,
  tempDir,
} from "./harness";

interface ToolResult {
  isError: boolean;
  json: Record<string, unknown>;
  text: string;
}

interface Session {
  client: Client;
  env: NodeJS.ProcessEnv;
  home: string;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  ok(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

const chromiumAvailable = existsSync(chromeBin);
if (!chromiumAvailable) {
  process.stderr.write(`Skipping multi-browser E2E: no Chromium at ${chromeBin}.\n`);
}

async function startSession(
  extra: NodeJS.ProcessEnv,
  seed: (env: NodeJS.ProcessEnv) => Promise<void> = () => Promise.resolve(),
): Promise<Session> {
  const home = await tempDir("bu-multi-e2e-");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BROWSER_USE_HOME: home,
    BROWSER_USE_MODE: "headless",
    BROWSER_USE_PROFILE: "default",
    BROWSER_USE_CHROME_PATH: chromeBin,
    BROWSER_USE_POINTER: "0",
    BROWSER_USE_PORT: String(await freePort()),
    ...extra,
  };
  await seed(env);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath],
    env: env as Record<string, string>,
    stderr: "inherit",
  });
  const client = new Client({ name: "browser-use-multi-browser-e2e", version: "1.0.0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: { type: string; text?: string }[];
      isError?: boolean;
    };
    const text = result.content.find((item) => item.type === "text")?.text ?? "";
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      // Snapshots are text, not JSON.
    }
    return { isError: result.isError === true, json, text };
  };
  return {
    client,
    env,
    home,
    call,
    ok: async (name, args) => {
      const result = await call(name, args);
      if (result.isError) throw new Error(`${name} failed: ${result.text}`);
      return result;
    },
    close: async () => {
      await client.close().catch(() => undefined);
      await cli(["stop"], env).catch(() => undefined);
      // The browser may still be flushing its profile for a moment after the daemon stops.
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
}

interface BrowserRow {
  browserId: string;
  kind: "live" | "launched";
  brand?: string;
  tabCount: number;
}

interface BrowserList {
  browsers: BrowserRow[];
  installed: { brand: string; name: string }[];
  maxLaunched: number;
}

interface TabRow {
  tabId: number;
  url: string;
  browser?: string;
}

const listBrowsers = async (session: Session): Promise<BrowserList> =>
  JSON.parse((await session.ok("browser_browsers")).text) as BrowserList;

const listTabs = async (session: Session): Promise<TabRow[]> =>
  JSON.parse((await session.ok("browser_tabs")).text) as TabRow[];

const titleOf = async (session: Session, tabId: number): Promise<unknown> =>
  (await session.ok("browser_evaluate", { tabId, expression: "document.title" })).json.value;

describe.skipIf(!chromiumAvailable)("multiple browsers through the MCP server", () => {
  let fixture: FixtureServer | undefined;
  const origin = () => fixture?.origin ?? "";

  beforeAll(async () => {
    assertBuilt();
    fixture = await startFixtureServer();
  });

  afterAll(async () => {
    await fixture?.close();
  });

  it("lists the primary browser and the installed brands", async () => {
    const session = await startSession({});
    try {
      const list = await listBrowsers(session);
      expect(list.maxLaunched).toBe(4);
      expect(list.installed.length).toBeGreaterThan(0);
      expect(list.browsers).toHaveLength(1);
      expect(list.browsers[0]).toMatchObject({ kind: "launched" });
      expect(list.browsers[0]?.browserId).toMatch(/-1$/);
    } finally {
      await session.close();
    }
  });

  it("runs a second launched browser next to the primary, and closes it on request", async () => {
    const session = await startSession({});
    try {
      const list = await listBrowsers(session);
      const primary = list.browsers[0];
      // BROWSER_USE_CHROME_PATH makes the primary the "custom" brand, which owns the default
      // profile; the stock Chromium brand has its own profile directory, so it can run beside it.
      expect(list.installed.map((entry) => entry.brand)).toEqual(
        expect.arrayContaining(["custom", "chromium"]),
      );

      // A second browser on the primary's default profile is refused...
      const clash = await session.call("browser_launch", {
        browser: primary?.brand,
        profile: "default",
      });
      expect(clash.isError, clash.text).toBe(true);

      // ...while another brand with its own profile works.
      const launched = await session.ok("browser_launch", { browser: "chromium" });
      const secondId = launched.json.browserId as string;
      expect(secondId).toBe("chromium-1");
      expect(launched.json).toMatchObject({ kind: "launched", profile: "default", headless: true });

      const first = await session.ok("browser_open_tab", { url: `${origin()}/` });
      const second = await session.ok("browser_open_tab", {
        url: `${origin()}/next.html`,
        browser: secondId,
      });
      const firstTab = first.json.tabId as number;
      const secondTab = second.json.tabId as number;
      expect(firstTab).not.toBe(secondTab);

      const tabs = await listTabs(session);
      expect(tabs.find((tab) => tab.tabId === firstTab)?.browser).toBe(primary?.browserId);
      expect(tabs.find((tab) => tab.tabId === secondTab)?.browser).toBe(secondId);
      expect(await titleOf(session, secondTab)).toBe("Next");
      expect(await titleOf(session, firstTab)).not.toBe("Next");

      await session.ok("browser_close_browser", { browserId: secondId });
      const gone = await session.call("browser_evaluate", {
        tabId: secondTab,
        expression: "document.title",
      });
      expect(gone.isError).toBe(true);
      expect(gone.text).toContain("TAB_NOT_CONNECTED");
      expect(await titleOf(session, firstTab)).not.toBe("Next");
      expect((await listBrowsers(session)).browsers).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it("rejects a browser beyond BROWSER_USE_MAX_BROWSERS with LIMIT_EXCEEDED", async () => {
    const session = await startSession({ BROWSER_USE_MAX_BROWSERS: "2" });
    try {
      await session.ok("browser_launch", { browser: "chromium" });
      const third = await session.call("browser_launch", { browser: "chromium", profile: "guest" });
      expect(third.isError).toBe(true);
      expect(third.text).toContain("LIMIT_EXCEEDED");
      expect((await listBrowsers(session)).maxLaunched).toBe(2);
    } finally {
      await session.close();
    }
  });

  it("exposes 44 tools including the browser management tools", async () => {
    const session = await startSession({});
    try {
      const { tools } = await session.client.listTools();
      expect(tools).toHaveLength(44);
      const names = tools.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining(["browser_launch", "browser_browsers", "browser_close_browser"]),
      );
    } finally {
      await session.close();
    }
  });
});
