import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXTENSION_ID } from "@browser-use/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { extensionIdFromPublicKey } from "../src/extensions/extension-id";
import { ExtensionStore } from "../src/extensions/store";
import { buildCrx3 } from "./helpers/crx";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bu-store-"));
  tempDirs.push(dir);
  return dir;
}

async function makeSource(manifest: Record<string, unknown>, extra: Record<string, string> = {}) {
  const dir = await tmp();
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(extra)) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  return dir;
}

async function newStore() {
  const root = await tmp();
  const dir = join(root, "extensions");
  return { dir, store: new ExtensionStore(dir) };
}

const baseManifest = { manifest_version: 3, name: "BU Fixture", version: "1.2.3" };

function rsaDer(): Uint8Array {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return new Uint8Array(publicKey.export({ type: "spki", format: "der" }));
}

describe("ExtensionStore.add (directory)", () => {
  it("pins a generated key into the copy, leaves the source untouched and records the id", async () => {
    const { store, dir } = await newStore();
    const source = await makeSource(baseManifest, { "panel.html": "<p>hi</p>" });
    const before = await readFile(join(source, "manifest.json"), "utf8");

    const { entry, permissions } = await store.add({
      source: { kind: "directory", path: source },
      grantSiteAccess: false,
    });

    expect(entry).toMatchObject({
      name: "bu-fixture",
      extensionName: "BU Fixture",
      version: "1.2.3",
      source,
      enabled: true,
      grantSiteAccess: false,
    });
    expect(entry.id).toMatch(/^[a-p]{32}$/);
    expect(permissions).toEqual([]);
    const copied = JSON.parse(await readFile(join(dir, "bu-fixture", "manifest.json"), "utf8")) as {
      key: string;
    };
    expect(extensionIdFromPublicKey(Buffer.from(copied.key, "base64"))).toBe(entry.id);
    expect(await readFile(join(dir, "bu-fixture", "panel.html"), "utf8")).toBe("<p>hi</p>");
    expect(await readFile(join(source, "manifest.json"), "utf8")).toBe(before);
    expect(await store.loaded()).toEqual([
      {
        id: entry.id,
        name: "BU Fixture",
        version: "1.2.3",
        dir: join(dir, "bu-fixture"),
        grantSiteAccess: false,
      },
    ]);
  });

  it("keeps the id of a manifest that already has a key", async () => {
    const { store } = await newStore();
    const real = JSON.parse(
      await readFile(new URL("../../extension/public/manifest.json", import.meta.url), "utf8"),
    ) as { key: string };
    const source = await makeSource({ ...baseManifest, key: real.key });
    const { entry } = await store.add({
      source: { kind: "directory", path: source },
      grantSiteAccess: false,
    });
    expect(entry.id).toBe(EXTENSION_ID);
  });

  it("rejects the same name twice and the same extension under another name", async () => {
    const { store } = await newStore();
    const real = JSON.parse(
      await readFile(new URL("../../extension/public/manifest.json", import.meta.url), "utf8"),
    ) as { key: string };
    const source = await makeSource({ ...baseManifest, key: real.key });
    await store.add({ source: { kind: "directory", path: source }, grantSiteAccess: false });
    await expect(
      store.add({ source: { kind: "directory", path: source }, grantSiteAccess: false }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      store.add({
        source: { kind: "directory", path: source },
        name: "another-name",
        grantSiteAccess: false,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await store.list()).toHaveLength(1);
  });

  it("patches host permissions only when site access is granted", async () => {
    const manifest = { ...baseManifest, optional_host_permissions: ["<all_urls>"] };
    const granted = await newStore();
    const a = await granted.store.add({
      source: { kind: "directory", path: await makeSource(manifest) },
      grantSiteAccess: true,
    });
    expect(a.entry.grantSiteAccess).toBe(true);
    expect(a.permissions).toEqual(["host: <all_urls>"]);
    expect(
      JSON.parse(await readFile(join(granted.dir, "bu-fixture", "manifest.json"), "utf8")),
    ).toMatchObject({ host_permissions: ["<all_urls>"] });

    const plain = await newStore();
    const b = await plain.store.add({
      source: { kind: "directory", path: await makeSource(manifest) },
      grantSiteAccess: false,
    });
    expect(b.permissions).toEqual(["optional host: <all_urls>"]);
    expect(
      JSON.parse(await readFile(join(plain.dir, "bu-fixture", "manifest.json"), "utf8")),
    ).not.toHaveProperty("host_permissions");
  });

  it("uses an explicit name when valid and rejects an invalid one", async () => {
    const { store } = await newStore();
    const source = await makeSource(baseManifest);
    for (const bad of ["../x", "Has Space", "-lead", ""]) {
      await expect(
        store.add({
          source: { kind: "directory", path: source },
          name: bad,
          grantSiteAccess: false,
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    const { entry } = await store.add({
      source: { kind: "directory", path: source },
      name: "mine",
      grantSiteAccess: false,
    });
    expect(entry.name).toBe("mine");
  });

  it("skips symbolic links inside the source instead of following them", async () => {
    const { store, dir } = await newStore();
    const secret = join(await tmp(), "secret.txt");
    await writeFile(secret, "TOP SECRET");
    const source = await makeSource(baseManifest, { "ok.txt": "fine" });
    await symlink(secret, join(source, "link.txt"));
    await store.add({ source: { kind: "directory", path: source }, grantSiteAccess: false });
    const copied = await readdir(join(dir, "bu-fixture"));
    expect(copied).toContain("ok.txt");
    expect(copied).not.toContain("link.txt");
  });

  it("rejects a source that is not a directory or has no manifest, leaving nothing behind", async () => {
    const { store, dir } = await newStore();
    const empty = await tmp();
    const file = join(await tmp(), "f.txt");
    await writeFile(file, "x");
    for (const path of [empty, file, join(empty, "missing")]) {
      await expect(
        store.add({ source: { kind: "directory", path }, grantSiteAccess: false }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect(await store.list()).toEqual([]);
    expect((await readdir(dir).catch(() => [])).filter((n) => n !== "extensions.json")).toEqual([]);
  });
});

describe("ExtensionStore.add (crx)", () => {
  it("keeps the id from the header and pins the key into the extracted manifest", async () => {
    const { store, dir } = await newStore();
    const der = rsaDer();
    const crx = buildCrx3({
      files: { "manifest.json": JSON.stringify(baseManifest), "panel.html": "<p>x</p>" },
      publicKeyDer: der,
    });
    const { entry } = await store.add({
      source: { kind: "crx", bytes: crx, origin: "store:abc" },
      grantSiteAccess: false,
    });
    expect(entry.id).toBe(extensionIdFromPublicKey(der));
    expect(entry.source).toBe("store:abc");
    const stored = JSON.parse(await readFile(join(dir, "bu-fixture", "manifest.json"), "utf8")) as {
      key: string;
    };
    expect(Buffer.from(stored.key, "base64")).toEqual(Buffer.from(der));
  });

  it("leaves no staging directory and no index entry when the archive is corrupt", async () => {
    const { store, dir } = await newStore();
    const good = buildCrx3({
      files: { "manifest.json": JSON.stringify(baseManifest) },
      publicKeyDer: rsaDer(),
    });
    const broken = good.slice(0, good.length - 20);
    await expect(
      store.add({
        source: { kind: "crx", bytes: broken, origin: "x" },
        grantSiteAccess: false,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await store.list()).toEqual([]);
    await expect(readdir(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a CRX whose zip has no manifest, leaving nothing behind", async () => {
    const { store, dir } = await newStore();
    const crx = buildCrx3({ files: { "readme.txt": "x" }, publicKeyDer: rsaDer() });
    await expect(
      store.add({ source: { kind: "crx", bytes: crx, origin: "x" }, grantSiteAccess: false }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(readdir(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not remove a store directory that already held extensions when a later add fails", async () => {
    const { store, dir } = await newStore();
    const source = await makeSource(baseManifest);
    await store.add({ source: { kind: "directory", path: source }, grantSiteAccess: false });
    await expect(
      store.add({
        source: { kind: "crx", bytes: new Uint8Array([1, 2, 3]), origin: "x" },
        grantSiteAccess: false,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect((await readdir(dir)).sort()).toEqual(["bu-fixture", "extensions.json"]);
  });

  it("leaves no temporary file behind when the index cannot be written", async () => {
    const { store, dir } = await newStore();
    const source = await makeSource(baseManifest);
    await mkdir(dir, { recursive: true });
    // A directory where the index file belongs makes the final rename fail.
    await mkdir(join(dir, "extensions.json"));
    await expect(
      store.add({ source: { kind: "directory", path: source }, grantSiteAccess: false }),
    ).rejects.toBeDefined();
    expect((await readdir(dir)).sort()).toEqual(["extensions.json"]);
  });
});

describe("ExtensionStore lifecycle", () => {
  async function withOne() {
    const ctx = await newStore();
    const { entry } = await ctx.store.add({
      source: { kind: "directory", path: await makeSource(baseManifest) },
      grantSiteAccess: false,
    });
    return { ...ctx, entry };
  }

  it("setEnabled(false) hides it from loaded() and setEnabled(true) restores it", async () => {
    const { store, entry } = await withOne();
    expect((await store.setEnabled("bu-fixture", false)).enabled).toBe(false);
    expect(await store.loaded()).toEqual([]);
    expect((await store.setEnabled(entry.id, true)).enabled).toBe(true);
    expect(await store.loaded()).toHaveLength(1);
  });

  it("removes by name or by id, deleting the directory and the entry", async () => {
    const { store, dir, entry } = await withOne();
    await store.remove(entry.id);
    expect(await store.list()).toEqual([]);
    await expect(stat(join(dir, "bu-fixture"))).rejects.toThrow();
    const again = await store.add({
      source: { kind: "directory", path: await makeSource(baseManifest) },
      grantSiteAccess: false,
    });
    await store.remove(again.entry.name);
    expect(await store.list()).toEqual([]);
  });

  it("throws INVALID_ARGUMENT for an unknown name", async () => {
    const { store } = await withOne();
    await expect(store.remove("nope")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(store.setEnabled("nope", true)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("skips an entry whose directory vanished", async () => {
    const { store, dir } = await withOne();
    await rm(join(dir, "bu-fixture"), { recursive: true });
    expect(await store.loaded()).toEqual([]);
    expect(await store.list()).toHaveLength(1);
  });

  it("returns [] for a store directory that does not exist", async () => {
    const root = await tmp();
    expect(await new ExtensionStore(join(root, "nope")).list()).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("creates the store directory owner-only", async () => {
    const { dir } = await withOne();
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it("writes the index atomically (no temp files left)", async () => {
    const { dir } = await withOne();
    expect((await readdir(dir)).sort()).toEqual(["bu-fixture", "extensions.json"]);
  });

  it("refuses a corrupt index with a hint instead of overwriting it", async () => {
    const { store, dir } = await withOne();
    await writeFile(join(dir, "extensions.json"), "{not json");
    await expect(store.list()).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      hint: expect.stringMatching(/extensions\.json/) as string,
    });
    expect(await readFile(join(dir, "extensions.json"), "utf8")).toBe("{not json");
  });

  it("refuses an index entry whose name could escape the store directory", async () => {
    const { store, dir } = await withOne();
    await writeFile(
      join(dir, "extensions.json"),
      JSON.stringify({
        version: 1,
        extensions: [
          {
            name: "../escape",
            id: "a".repeat(32),
            extensionName: "x",
            version: "1",
            source: "x",
            enabled: true,
            grantSiteAccess: false,
          },
        ],
      }),
    );
    await expect(store.list()).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(store.remove("../escape")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});
