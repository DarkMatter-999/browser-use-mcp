import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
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
  here,
  poll,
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
  process.stderr.write(`Skipping extension MCP E2E: no Chromium at ${chromeBin}.\n`);
}

async function startSession(
  extra: NodeJS.ProcessEnv,
  seed: (env: NodeJS.ProcessEnv) => Promise<void> = () => Promise.resolve(),
): Promise<Session> {
  const home = await tempDir("bu-extmcp-e2e-");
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
  const client = new Client({ name: "browser-use-extension-e2e", version: "1.0.0" });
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

describe.skipIf(!chromiumAvailable)("extension control through the MCP server", () => {
  let fixture: FixtureServer | undefined;

  beforeAll(async () => {
    assertBuilt();
    fixture = await startFixtureServer();
  });

  afterAll(async () => {
    await fixture?.close();
  });

  it("controls an installed extension with the ordinary browser tools", async () => {
    const session = await startSession({}, async (env) => {
      const out = await cli(["extensions", "add", join(here, "fixture-extension")], env);
      expect(out).toContain("BU Fixture");
    });
    try {
      const status = await session.ok("browser_status");
      expect(status.json).toMatchObject({
        mode: "headless",
        capabilities: { extensions: true },
      });

      const listed = await session.call("browser_extensions");
      const extensions = JSON.parse(listed.text) as { id: string; name: string }[];
      expect(extensions).toMatchObject([{ name: "BU Fixture", hasDevtoolsPage: true }]);

      const page = await session.ok("browser_open_tab", {
        url: `${fixture?.origin ?? ""}/index.html`,
      });
      const pageTab = page.json.tabId as number;
      const opened = await session.ok("browser_devtools_open", {
        tabId: pageTab,
        panel: "BU Fixture Panel",
      });
      const panelTab = opened.json.tabId as number;

      const tabs = JSON.parse((await session.ok("browser_tabs")).text) as {
        tabId: number;
        kind?: string;
        parentTabId?: number;
        extensionId?: string;
      }[];
      expect(tabs.find((tab) => tab.tabId === panelTab)).toMatchObject({
        kind: "devtools_panel",
        parentTabId: pageTab,
        extensionId: extensions[0]?.id,
      });

      const snapshot = await session.ok("browser_snapshot", { tabId: panelTab });
      const button = /button "Count"[^\n]*\[ref=(e\d+)\]|\[ref=(e\d+)\][^\n]*button "Count"/.exec(
        snapshot.text,
      );
      expect(snapshot.text, snapshot.text).toContain("Count");
      const ref = button?.[1] ?? button?.[2];
      await session.ok(
        "browser_click",
        ref ? { tabId: panelTab, ref } : { tabId: panelTab, selector: "#count" },
      );
      await poll(
        async () =>
          (
            await session.ok("browser_evaluate", {
              tabId: panelTab,
              expression: "document.getElementById('out').textContent",
            })
          ).json.value === "1"
            ? true
            : undefined,
        { what: "the panel counter to read 1" },
      );
      await session.ok("browser_fill", { tabId: panelTab, selector: "#name", value: "mcp" });
      expect(
        (
          await session.ok("browser_evaluate", {
            tabId: panelTab,
            expression: "document.getElementById('name').value",
          })
        ).json.value,
      ).toBe("mcp");

      const shot = await session.call("browser_screenshot", { tabId: panelTab });
      expect(shot.isError, shot.text).toBe(false);

      const popup = await session.ok("browser_extension_open", {
        extensionId: extensions[0]?.id,
        kind: "popup",
        tabId: pageTab,
      });
      expect(
        (
          await session.ok("browser_evaluate", {
            tabId: popup.json.tabId as number,
            expression: "document.querySelector('h1').textContent",
          })
        ).json.value,
      ).toBe("Fixture popup");

      const bad = await session.call("browser_extension_open", {
        extensionId: extensions[0]?.id,
        kind: "page",
        path: "../escape.html",
      });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain("INVALID_ARGUMENT");
    } finally {
      await session.close();
    }
  });

  it("reports UNSUPPORTED_CAPABILITY when no extension is enabled", async () => {
    const session = await startSession({});
    try {
      expect((await session.ok("browser_status")).json).toMatchObject({
        capabilities: { extensions: false },
      });
      for (const [name, args] of [
        ["browser_extensions", {}],
        ["browser_devtools_open", { tabId: 1 }],
        ["browser_extension_open", { extensionId: "a".repeat(32), kind: "options" }],
      ] as const) {
        const result = await session.call(name, args);
        expect(result.isError, name).toBe(true);
        expect(result.text).toContain("UNSUPPORTED_CAPABILITY");
        expect(result.text).toContain("extensions add");
      }
    } finally {
      await session.close();
    }
  });

  it("starts without extension control when every extension is disabled", async () => {
    const session = await startSession({}, async (env) => {
      await cli(["extensions", "add", join(here, "fixture-extension"), "--name", "fx"], env);
      await cli(["extensions", "disable", "fx"], env);
    });
    try {
      expect((await session.ok("browser_status")).json).toMatchObject({
        capabilities: { extensions: false },
      });
      expect((await session.call("browser_extensions")).text).toContain("UNSUPPORTED_CAPABILITY");
    } finally {
      await session.close();
    }
  });

  it("ignores installed extensions with the guest profile", async () => {
    const session = await startSession({ BROWSER_USE_PROFILE: "guest" }, async (env) => {
      await cli(["extensions", "add", join(here, "fixture-extension")], env);
    });
    try {
      const status = await session.call("browser_status");
      if (status.isError) {
        // This browser build has no guest mode, so the daemon cannot start at all: the point of the
        // case (extensions are never loaded into a guest profile) holds, but there is nothing to call.
        expect(status.text).toMatch(/guest/i);
        return;
      }
      expect(status.json).toMatchObject({ profile: "guest", capabilities: { extensions: false } });
      expect((await session.call("browser_extensions")).text).toContain("UNSUPPORTED_CAPABILITY");
    } finally {
      await session.close();
    }
  });
});
