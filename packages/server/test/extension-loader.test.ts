import { describe, expect, it } from "vitest";
import type { BrowserContext } from "playwright-core";
import { loadUnpackedExtension } from "../src/daemon/extension-loader";

const ID = "abcdefghijklmnopabcdefghijklmnop";

function fakeSession(answer: () => Promise<unknown>) {
  const sent: { method: string; params: unknown }[] = [];
  let detached = 0;
  const session = {
    send: (method: string, params: unknown) => {
      sent.push({ method, params });
      return answer();
    },
    detach: () => {
      detached += 1;
      return Promise.resolve();
    },
  };
  return { session, sent, detached: () => detached };
}

function fakeContext(session: unknown): BrowserContext {
  return {
    browser: () => ({ newBrowserCDPSession: () => Promise.resolve(session) }),
  } as unknown as BrowserContext;
}

describe("loadUnpackedExtension", () => {
  it("sends Extensions.loadUnpacked with the directory and returns the id", async () => {
    const { session, sent } = fakeSession(() => Promise.resolve({ id: ID }));
    await expect(loadUnpackedExtension(fakeContext(session), "/ext/one")).resolves.toBe(ID);
    expect(sent).toEqual([{ method: "Extensions.loadUnpacked", params: { path: "/ext/one" } }]);
  });

  it("detaches the session after a successful load", async () => {
    const { session, detached } = fakeSession(() => Promise.resolve({ id: ID }));
    await loadUnpackedExtension(fakeContext(session), "/ext/one");
    expect(detached()).toBe(1);
  });

  it("detaches the session and throws INTERNAL naming the directory when the browser refuses", async () => {
    const { session, detached } = fakeSession(() =>
      Promise.reject(new Error("Could not load extension")),
    );
    const failure = loadUnpackedExtension(fakeContext(session), "/ext/one");
    await expect(failure).rejects.toMatchObject({ code: "INTERNAL" });
    await expect(failure).rejects.toThrow("/ext/one");
    expect(detached()).toBe(1);
  });

  it("throws INTERNAL when the context has no browser connection", async () => {
    const context = { browser: () => null } as unknown as BrowserContext;
    await expect(loadUnpackedExtension(context, "/ext/one")).rejects.toMatchObject({
      code: "INTERNAL",
    });
  });

  it("throws INTERNAL when the response has no id", async () => {
    const { session } = fakeSession(() => Promise.resolve({}));
    await expect(loadUnpackedExtension(fakeContext(session), "/ext/one")).rejects.toMatchObject({
      code: "INTERNAL",
    });
  });
});
