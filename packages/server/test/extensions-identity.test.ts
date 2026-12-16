import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXTENSION_ID } from "@browser-use/protocol";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { extensionIdFromPublicKey, generateExtensionKey } from "../src/extensions/extension-id";
import { extractZip, parseCrx3, safeEntryPath } from "../src/extensions/crx";
import {
  describePermissions,
  manifestName,
  readManifest,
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

  it("rejects a header larger than 256 KiB even when it is otherwise valid", () => {
    const crx = buildCrx3({
      files: { "manifest.json": "{}" },
      publicKeyDer: rsaDer(),
      padHeader: 300_000,
    });
    expect(() => parseCrx3(crx)).toThrow(
      expect.objectContaining({
        code: "INVALID_ARGUMENT",
        message: expect.stringMatching(/too large/i) as string,
      }),
    );
  });

  it.each([
    ["a truncated fixed64 field", [57, 1, 2, 3]],
    ["a truncated fixed32 field", [61, 1]],
    ["an unsupported wire type", [59]],
    ["a length that runs past the header", [10, 200, 1]],
    ["an over-long varint", [8, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1]],
  ])("rejects a header with %s after otherwise valid fields", (_label, trailer) => {
    const crx = buildCrx3({
      files: { "manifest.json": "{}" },
      publicKeyDer: rsaDer(),
      headerTrailer: new Uint8Array(trailer),
    });
    expect(() => parseCrx3(crx)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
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

describe("parser robustness (seeded fuzz)", () => {
  function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("parseCrx3 only returns or throws BrowserUseError on mutated and truncated input", () => {
    const random = mulberry32(1234);
    const valid = buildCrx3({ files: { "manifest.json": "{}" }, publicKeyDer: rsaDer() });
    for (let round = 0; round < 3000; round++) {
      const bytes = valid.slice(0, 1 + Math.floor(random() * valid.length));
      const flips = 1 + Math.floor(random() * 6);
      for (let flip = 0; flip < flips; flip++) {
        // Concentrate on the 12 prefix bytes and the header, where the parser does real work.
        const index = Math.floor(random() * Math.min(bytes.length, 400));
        bytes[index] = Math.floor(random() * 256);
      }
      try {
        parseCrx3(bytes);
      } catch (error) {
        expect(error).toMatchObject({ name: "BrowserUseError" });
      }
    }
  });

  it("extractZip only returns or throws BrowserUseError on mutated zips", async () => {
    const random = mulberry32(99);
    const valid = zipSync({ "manifest.json": strToU8("{}"), "a/b.txt": strToU8("hello") });
    for (let round = 0; round < 300; round++) {
      const bytes = valid.slice(0, 1 + Math.floor(random() * valid.length));
      for (let flip = 0; flip < 3; flip++) {
        bytes[Math.floor(random() * bytes.length)] = Math.floor(random() * 256);
      }
      const dest = await tmp();
      try {
        await extractZip(bytes, dest);
      } catch (error) {
        expect(error).toMatchObject({ name: "BrowserUseError" });
      }
    }
  });
});

describe("safeEntryPath", () => {
  it("returns a path inside the destination for ordinary names", () => {
    expect(safeEntryPath("/dest", "a/b.txt")).toBe(join("/dest", "a", "b.txt"));
  });

  it.each([
    ["a NUL byte", "a\0b.txt"],
    ["a control character", "bad\u0001.txt"],
    ["a DEL character", "bad\u007f.txt"],
    ["a drive letter", "C:evil.txt"],
    ["a drive letter with slash", "C:/evil.txt"],
    ["an empty name", ""],
    ["a name that is only a dot segment", "./"],
    ["an over-long segment", `${"x".repeat(256)}.txt`],
    ["an over-long path", `${"d/".repeat(600)}f.txt`],
  ])("rejects %s", (_label, name) => {
    expect(() => safeEntryPath("/dest", name)).toThrow(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    );
  });
});

describe("extractZip", () => {
  it("writes only the declared size when a zip lies about its uncompressed size", async () => {
    const dest = await tmp();
    const zip = zipSync({ "z.bin": new Uint8Array(5 * 1024 * 1024) });
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    for (let i = 0; i + 30 < zip.length; i++) {
      if (view.getUint32(i, true) === 0x04034b50) view.setUint32(i + 22, 10, true);
      if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 10, true);
    }
    await extractZip(zip, dest);
    expect((await readFile(join(dest, "z.bin"))).length).toBe(10);
  });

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

  it("does not follow a path-traversing default_locale", async () => {
    const parent = await tmp();
    const { mkdir, writeFile } = await import("node:fs/promises");
    const dir = join(parent, "ext");
    await mkdir(join(dir, "_locales"), { recursive: true });
    await writeFile(
      join(parent, "messages.json"),
      JSON.stringify({ appName: { message: "LEAKED" } }),
    );
    const manifest = { name: "__MSG_appName__", version: "1", default_locale: "../.." };
    expect(await manifestName(dir, manifest)).toBe("__MSG_appName__");
  });

  it("rejects a manifest over 1 MiB", async () => {
    const dir = await tmp();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(dir, "manifest.json"),
      JSON.stringify({ name: "X", version: "1", pad: "x".repeat(1024 * 1024) }),
    );
    await expect(readManifest(dir)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringMatching(/too large/i) as string,
    });
  });

  it("a __proto__ key in a manifest cannot pollute prototypes", async () => {
    const dir = await tmp();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(dir, "manifest.json"),
      '{"name":"X","version":"1","__proto__":{"polluted":true}}',
    );
    const manifest = withSiteAccess(withKey(await readManifest(dir), "QUJD"));
    expect(Object.getPrototypeOf(manifest)).toBe(Object.prototype);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect((manifest as { polluted?: boolean }).polluted).toBeUndefined();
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
