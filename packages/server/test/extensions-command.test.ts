import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runExtensions } from "../src/commands/extensions";
import type { CommandContext } from "../src/commands/context";
import { resolvePaths } from "../src/config";
import { extensionIdFromPublicKey } from "../src/extensions/extension-id";
import { run } from "../src/main";
import { buildCrx3 } from "./helpers/crx";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bu-extcmd-"));
  tempDirs.push(dir);
  return dir;
}

async function setup() {
  const home = await tmp();
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CommandContext = {
    io: { out: (t) => out.push(t), err: (t) => err.push(t) },
    paths: resolvePaths({ BROWSER_USE_HOME: home }),
    env: { BROWSER_USE_HOME: home },
    entryScript: "",
    clientVersion: "1.0.0",
    connect: () => Promise.reject(new Error("the extensions command must not contact the daemon")),
  };
  return { home, ctx, text: () => out.join(""), errText: () => err.join("") };
}

function crxFor(manifest: Record<string, unknown>): { bytes: Uint8Array; id: string } {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const der = new Uint8Array(publicKey.export({ type: "spki", format: "der" }));
  return {
    bytes: buildCrx3({ files: { "manifest.json": JSON.stringify(manifest) }, publicKeyDer: der }),
    id: extensionIdFromPublicKey(der),
  };
}

async function makeDir(manifest: Record<string, unknown>): Promise<string> {
  const dir = await tmp();
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  return dir;
}

const manifest = {
  manifest_version: 3,
  name: "Fixture Tool",
  version: "2.0.1",
  permissions: ["storage"],
  host_permissions: ["https://a.example/*"],
  optional_host_permissions: ["<all_urls>"],
};

const STORE_ID = "abcdefghijklmnopabcdefghijklmnop";

describe("extensions add", () => {
  it("downloads a store id, installs it, and prints name, version, id and permissions first", async () => {
    const { ctx, text, home } = await setup();
    const { bytes, id } = crxFor(manifest);
    const urls: string[] = [];
    const fetchFake = ((url: string | URL) => {
      urls.push(String(url));
      return Promise.resolve(new Response(bytes));
    }) as typeof fetch;
    expect(await runExtensions(ctx, ["add", STORE_ID], { fetch: fetchFake })).toBe(0);
    expect(urls[0]).toContain(STORE_ID);
    const out = text();
    expect(out).toContain("Fixture Tool");
    expect(out).toContain("2.0.1");
    expect(out).toContain(id);
    expect(out).toContain("permission: storage");
    expect(out).toContain("host: https://a.example/*");
    expect(out).toContain("Restart the daemon (browseruse-mcp stop) to apply.");
    expect(out.indexOf("permission: storage")).toBeLessThan(out.indexOf("Restart the daemon"));
    const index = JSON.parse(
      await readFile(join(home, "extensions", "extensions.json"), "utf8"),
    ) as {
      extensions: { id: string; grantSiteAccess: boolean }[];
    };
    expect(index.extensions).toMatchObject([{ id, grantSiteAccess: false }]);
  });

  it("accepts a store URL", async () => {
    const { ctx } = await setup();
    const { bytes } = crxFor(manifest);
    const urls: string[] = [];
    const fetchFake = ((url: string | URL) => {
      urls.push(String(url));
      return Promise.resolve(new Response(bytes));
    }) as typeof fetch;
    const url = `https://chromewebstore.google.com/detail/fixture/${STORE_ID}`;
    expect(await runExtensions(ctx, ["add", url], { fetch: fetchFake })).toBe(0);
    expect(urls[0]).toContain(STORE_ID);
  });

  it("installs a local .crx file without touching the network", async () => {
    const { ctx, text } = await setup();
    const { bytes, id } = crxFor(manifest);
    const file = join(await tmp(), "thing.crx");
    await writeFile(file, bytes);
    const fetchFake = (() => Promise.reject(new Error("no network"))) as typeof fetch;
    expect(await runExtensions(ctx, ["add", file], { fetch: fetchFake })).toBe(0);
    expect(text()).toContain(id);
  });

  it("installs a directory, honours --name, and --grant-site-access marks the entry", async () => {
    const { ctx, text } = await setup();
    const dir = await makeDir(manifest);
    expect(await runExtensions(ctx, ["add", dir, "--name", "mine", "--grant-site-access"])).toBe(0);
    expect(text()).toContain("host: <all_urls>");
    const out = await setupList(ctx);
    expect(out).toMatchObject([{ name: "mine", enabled: true, grantSiteAccess: true }]);
  });

  it("exits 1 with a message for an unreadable path and leaves nothing behind", async () => {
    const { ctx, errText, home } = await setup();
    expect(await runExtensions(ctx, ["add", join(home, "does-not-exist")])).toBe(1);
    expect(errText()).not.toBe("");
    const entries = await readdir(join(home, "extensions")).catch(() => []);
    expect(entries.filter((name) => name !== "extensions.json")).toEqual([]);
    expect(await setupList(ctx)).toEqual([]);
  });

  it("exits 1 with the status and nothing installed when the store returns 404", async () => {
    const { ctx, errText, home } = await setup();
    const fetchFake = (() => Promise.resolve(new Response("", { status: 404 }))) as typeof fetch;
    expect(await runExtensions(ctx, ["add", STORE_ID], { fetch: fetchFake })).toBe(1);
    expect(errText()).toContain("404");
    const entries = await readdir(join(home, "extensions")).catch(() => []);
    expect(entries.filter((name) => name !== "extensions.json")).toEqual([]);
  });

  it("exits 1 for a corrupt .crx", async () => {
    const { ctx, errText } = await setup();
    const file = join(await tmp(), "bad.crx");
    await writeFile(file, new Uint8Array([1, 2, 3, 4]));
    expect(await runExtensions(ctx, ["add", file])).toBe(1);
    expect(errText()).not.toBe("");
    expect(await setupList(ctx)).toEqual([]);
  });

  it("exits 2 with usage when the source or flag is missing or unknown", async () => {
    const { ctx, errText } = await setup();
    expect(await runExtensions(ctx, ["add"])).toBe(2);
    expect(errText()).toContain("Usage");
    expect(await runExtensions(ctx, ["add", "x", "--bogus"])).toBe(2);
    expect(await runExtensions(ctx, ["add", "x", "--name"])).toBe(2);
  });
});

async function setupList(ctx: CommandContext): Promise<unknown[]> {
  const out: string[] = [];
  const code = await runExtensions(
    { ...ctx, io: { out: (t) => out.push(t), err: () => undefined } },
    ["list", "--json"],
  );
  expect(code).toBe(0);
  return JSON.parse(out.join("")) as unknown[];
}

describe("extensions list / enable / disable / remove", () => {
  it("list --json prints the entries and plain list prints a table", async () => {
    const { ctx, text } = await setup();
    await runExtensions(ctx, ["add", await makeDir(manifest), "--name", "mine"]);
    const entries = await setupList(ctx);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      name: "mine",
      extensionName: "Fixture Tool",
      version: "2.0.1",
    });
    const before = text().length;
    expect(await runExtensions(ctx, ["list"])).toBe(0);
    const table = text().slice(before);
    expect(table).toContain("mine");
    expect(table).toContain("Fixture Tool");
    expect(table).toContain("enabled");
  });

  it("list says so when nothing is installed", async () => {
    const { ctx, text } = await setup();
    expect(await runExtensions(ctx, ["list"])).toBe(0);
    expect(text()).toContain("No extensions installed");
    expect(await setupList(ctx)).toEqual([]);
  });

  it("disable then list shows enabled:false, enable turns it back on, and it reminds to restart", async () => {
    const { ctx, text } = await setup();
    await runExtensions(ctx, ["add", await makeDir(manifest), "--name", "mine"]);
    expect(await runExtensions(ctx, ["disable", "mine"])).toBe(0);
    expect(text()).toContain("Restart the daemon");
    expect(await setupList(ctx)).toMatchObject([{ name: "mine", enabled: false }]);
    expect(await runExtensions(ctx, ["enable", "mine"])).toBe(0);
    expect(await setupList(ctx)).toMatchObject([{ name: "mine", enabled: true }]);
  });

  it("remove deletes by name or id, and an unknown name exits 1", async () => {
    const { ctx, errText, home } = await setup();
    await runExtensions(ctx, ["add", await makeDir(manifest), "--name", "mine"]);
    expect(await runExtensions(ctx, ["remove", "ghost"])).toBe(1);
    expect(errText()).toContain("ghost");
    expect(await runExtensions(ctx, ["remove", "mine"])).toBe(0);
    expect(await setupList(ctx)).toEqual([]);
    expect(await readdir(join(home, "extensions"))).toEqual(["extensions.json"]);
  });

  it("exits 2 with usage for a missing argument or an unknown subcommand", async () => {
    const { ctx, errText } = await setup();
    expect(await runExtensions(ctx, ["remove"])).toBe(2);
    expect(await runExtensions(ctx, ["enable"])).toBe(2);
    expect(await runExtensions(ctx, ["list", "--bogus"])).toBe(2);
    expect(await runExtensions(ctx, ["frobnicate"])).toBe(2);
    expect(await runExtensions(ctx, [])).toBe(2);
    expect(errText()).toContain("Usage");
  });

  it("surfaces a corrupt index as exit 1 with the hint, without overwriting it", async () => {
    const { ctx, errText, home } = await setup();
    await runExtensions(ctx, ["add", await makeDir(manifest), "--name", "mine"]);
    const file = join(home, "extensions", "extensions.json");
    await writeFile(file, "{not json");
    expect(await runExtensions(ctx, ["list"])).toBe(1);
    expect(errText()).toContain("extensions.json");
    expect(await readFile(file, "utf8")).toBe("{not json");
  });
});

describe("main wiring", () => {
  it("routes `extensions` through run() and lists it in --help", async () => {
    const home = await tmp();
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t) };
    const deps = {
      paths: resolvePaths({ BROWSER_USE_HOME: home }),
      env: { BROWSER_USE_HOME: home },
    };
    expect(await run(["extensions", "list"], io, deps)).toBe(0);
    expect(out.join("")).toContain("No extensions installed");
    out.length = 0;
    await run(["--help"], io, deps);
    expect(out.join("")).toContain("extensions");
  });
});
