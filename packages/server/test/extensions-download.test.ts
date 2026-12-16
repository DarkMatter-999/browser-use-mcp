import { describe, expect, it } from "vitest";
import { STORE_PRODVERSION, downloadCrx, parseStoreReference } from "../src/extensions/download";

const ID = "abcdefghijklmnopabcdefghijklmnop";

describe("parseStoreReference", () => {
  it("accepts a bare extension id", () => {
    expect(parseStoreReference(ID)).toBe(ID);
  });

  it("accepts both Web Store URL forms, with and without a slug or query", () => {
    expect(parseStoreReference(`https://chromewebstore.google.com/detail/some-name/${ID}`)).toBe(
      ID,
    );
    expect(
      parseStoreReference(`https://chromewebstore.google.com/detail/some-name/${ID}?hl=en`),
    ).toBe(ID);
    expect(parseStoreReference(`https://chrome.google.com/webstore/detail/some-name/${ID}`)).toBe(
      ID,
    );
    expect(parseStoreReference(`https://chrome.google.com/webstore/detail/${ID}`)).toBe(ID);
  });

  it("rejects everything else", () => {
    for (const input of [
      "",
      "./some/dir",
      "ext.crx",
      "abc",
      `${ID}x`,
      ID.toUpperCase(),
      `https://evil.example/detail/slug/${ID}`,
      `https://chromewebstore.google.com.evil.example/detail/slug/${ID}`,
      `http://chromewebstore.google.com/detail/slug/${ID}`,
      "https://chromewebstore.google.com/detail/slug/not-an-id",
      "https://chromewebstore.google.com/search/foo",
    ]) {
      expect(parseStoreReference(input), input).toBeUndefined();
    }
  });
});

describe("downloadCrx", () => {
  it("requests the CRX3 update endpoint for the id and returns the bytes", async () => {
    const urls: string[] = [];
    const fetchFake = ((url: string | URL) => {
      urls.push(String(url));
      return Promise.resolve(new Response(new Uint8Array([1, 2, 3])));
    }) as typeof fetch;
    const bytes = await downloadCrx(ID, { fetch: fetchFake });
    expect([...bytes]).toEqual([1, 2, 3]);
    expect(urls).toHaveLength(1);
    const url = new URL(urls[0] ?? "");
    expect(url.origin).toBe("https://clients2.google.com");
    expect(url.pathname).toBe("/service/update2/crx");
    expect(url.searchParams.get("acceptformat")).toBe("crx3");
    expect(url.searchParams.get("prodversion")).toBe(STORE_PRODVERSION);
    expect(url.searchParams.get("x")).toBe(`id=${ID}&uc`);
  });

  it("rejects a non-200 response with the status in the message", async () => {
    const fetchFake = (() =>
      Promise.resolve(new Response("nope", { status: 404 }))) as typeof fetch;
    await expect(downloadCrx(ID, { fetch: fetchFake })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("404") as string,
    });
  });

  it("rejects an empty body", async () => {
    const fetchFake = (() => Promise.resolve(new Response(new Uint8Array()))) as typeof fetch;
    await expect(downloadCrx(ID, { fetch: fetchFake })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("rejects a body over maxBytes, including when content-length lies low", async () => {
    const big = (() => Promise.resolve(new Response(new Uint8Array(100)))) as typeof fetch;
    await expect(downloadCrx(ID, { fetch: big, maxBytes: 50 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    const lying = (() =>
      Promise.resolve(
        new Response(new Uint8Array(100), { headers: { "content-length": "10" } }),
      )) as typeof fetch;
    await expect(downloadCrx(ID, { fetch: lying, maxBytes: 50 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("turns a network failure into a clear INTERNAL error", async () => {
    const fetchFake = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    await expect(downloadCrx(ID, { fetch: fetchFake })).rejects.toMatchObject({
      code: "INTERNAL",
      message: expect.stringContaining("fetch failed") as string,
    });
  });

  it("refuses an id that is not a valid extension id", async () => {
    const fetchFake = (() => Promise.resolve(new Response("x"))) as typeof fetch;
    await expect(downloadCrx("../../x", { fetch: fetchFake })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });
});
