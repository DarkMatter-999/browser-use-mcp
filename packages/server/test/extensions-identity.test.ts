import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXTENSION_ID } from "@browser-use/protocol";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { extensionIdFromPublicKey, generateExtensionKey } from "../src/extensions/extension-id";
import { extractZip, parseCrx3 } from "../src/extensions/crx";
import {
  describePermissions,
  manifestName,
  withKey,
  withSiteAccess,
} from "../src/extensions/manifest";
import { buildCrx3 } from "./helpers/crx";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bu-ext-id-"));
  tempDirs.push(dir);
  return dir;
}

function rsaDer(): Uint8Array {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return new Uint8Array(publicKey.export({ type: "spki", format: "der" }));
}

describe("extension ids", () => {
  it("derives the Browser Use extension's real id from its manifest key", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../../extension/public/manifest.json", import.meta.url), "utf8"),
    ) as { key: string };
    expect(extensionIdFromPublicKey(Buffer.from(manifest.key, "base64"))).toBe(EXTENSION_ID);
  });

  it("generates a key whose id matches its own public key", () => {
    const { publicKeyBase64, id } = generateExtensionKey();
    expect(id).toMatch(/^[a-p]{32}$/);
    expect(extensionIdFromPublicKey(Buffer.from(publicKeyBase64, "base64"))).toBe(id);
  });
});

describe("parseCrx3", () => {
  it("returns the id, key and an extractable zip", async () => {
    const der = rsaDer();
    const crx = buildCrx3({
      files: { "manifest.json": '{"name":"X","version":"1"}', "sub/a.txt": "hello" },
      publicKeyDer: der,
    });
    const parsed = parseCrx3(crx);
    expect(parsed.id).toBe(extensionIdFromPublicKey(der));
    expect(Buffer.from(parsed.publicKey)).toEqual(Buffer.from(der));
    const dest = await tmp();
    await extractZip(parsed.zip, dest);
    expect(await readFile(join(dest, "sub/a.txt"), "utf8")).toBe("hello");
    expect(await readdir(dest)).toContain("manifest.json");
  });

  it("rejects wrong magic, version 2, truncation, and an id that matches no key", () => {
    const der = rsaDer();
    const good = buildCrx3({ files: { "manifest.json": "{}" }, publicKeyDer: der });
    const badMagic = good.slice();
    badMagic.set(strToU8("Xr24"), 0);
    const v2 = good.slice();
    new DataView(v2.buffer).setUint32(4, 2, true);
    const mismatched = buildCrx3({
      files: { "manifest.json": "{}" },
      publicKeyDer: der,
      crxId: new Uint8Array(16),
    });
    for (const bytes of [badMagic, v2, good.slice(0, 10), good.slice(0, 20), mismatched]) {
      expect(() => parseCrx3(bytes)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    }
  });
});

describe("extractZip", () => {
  it.each(["../evil.txt", "/abs.txt", "a\\b.txt", "ok/../../up.txt"])(
    "rejects the unsafe entry %s and writes nothing",
    async (name) => {
      const dest = await tmp();
      const zip = zipSync({ "fine.txt": strToU8("x"), [name]: strToU8("y") });
      await expect(extractZip(zip, dest)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(await readdir(dest)).toEqual([]);
    },
  );

  it("rejects a zip with more files than the limit, before writing", async () => {
    const dest = await tmp();
    const zip = zipSync({ "a.txt": strToU8("1"), "b.txt": strToU8("2"), "c.txt": strToU8("3") });
    await expect(extractZip(zip, dest, { maxFiles: 2, maxBytes: 1000 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    expect(await readdir(dest)).toEqual([]);
  });

  it("rejects a zip whose declared size exceeds the byte limit", async () => {
    const dest = await tmp();
    const zip = zipSync({ "big.txt": strToU8("x".repeat(5000)) });
    await expect(extractZip(zip, dest, { maxFiles: 10, maxBytes: 100 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    expect(await readdir(dest)).toEqual([]);
  });
});

describe("manifest helpers", () => {
  it("resolves a localized name through the default locale", async () => {
    const dir = await tmp();
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(dir, "_locales/en"), { recursive: true });
    await writeFile(
      join(dir, "_locales/en/messages.json"),
      JSON.stringify({ appName: { message: "Real Name" } }),
    );
    const manifest = { name: "__MSG_appName__", version: "1", default_locale: "en" };
    expect(await manifestName(dir, manifest)).toBe("Real Name");
    expect(await manifestName(dir, { name: "Plain", version: "1" })).toBe("Plain");
  });

  it("withKey sets only the key", () => {
    expect(withKey({ name: "X", version: "1" }, "QUJD")).toEqual({
      name: "X",
      version: "1",
      key: "QUJD",
    });
  });

  it("withSiteAccess merges optional hosts without duplicates and drops the optional list", () => {
    const patched = withSiteAccess({
      name: "X",
      version: "1",
      host_permissions: ["https://a/*"],
      optional_host_permissions: ["<all_urls>", "https://a/*"],
    });
    expect(patched.host_permissions).toEqual(["https://a/*", "<all_urls>"]);
    expect(patched).not.toHaveProperty("optional_host_permissions");
  });

  it("withSiteAccess leaves a manifest without optional hosts unchanged", () => {
    const manifest = { name: "X", version: "1", host_permissions: ["https://a/*"] };
    expect(withSiteAccess(manifest)).toEqual(manifest);
  });

  it("describes permissions in four labelled groups", () => {
    expect(
      describePermissions({
        name: "X",
        version: "1",
        permissions: ["tabs"],
        host_permissions: ["https://a/*"],
        optional_permissions: ["history"],
        optional_host_permissions: ["<all_urls>"],
      }),
    ).toEqual([
      "permission: tabs",
      "host: https://a/*",
      "optional permission: history",
      "optional host: <all_urls>",
    ]);
  });
});
