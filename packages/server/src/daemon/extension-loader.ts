import type { BrowserContext } from "playwright-core";
import { BrowserUseError } from "@browser-use/protocol";

function loadFailure(dir: string, reason: string, cause?: unknown): BrowserUseError {
  return new BrowserUseError("INTERNAL", `Could not load the extension in ${dir}: ${reason}`, {
    hint: "This browser may not allow loading extensions over DevTools. Try Chromium or Chrome for Testing, or disable the extension (browseruse-mcp extensions disable <name>).",
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * Loads an unpacked extension into a running browser and returns the id the browser gave it.
 *
 * This replaces `--load-extension`, which branded Chrome has ignored since version 137. The
 * `Extensions` DevTools domain is only served on the pipe connection that Playwright already holds
 * (never on the `--remote-debugging-port` socket) and only when the browser was started with
 * `--enable-unsafe-extension-debugging`. A loaded extension lasts until the browser exits.
 */
export async function loadUnpackedExtension(context: BrowserContext, dir: string): Promise<string> {
  const browser = context.browser();
  if (browser === null) throw loadFailure(dir, "the browser has no DevTools pipe connection");
  let session;
  try {
    session = await browser.newBrowserCDPSession();
  } catch (error) {
    throw loadFailure(dir, "could not open a browser-level DevTools session", error);
  }
  try {
    const result = (await session.send("Extensions.loadUnpacked", { path: dir })) as {
      id?: unknown;
    };
    if (typeof result.id !== "string" || result.id === "") {
      throw loadFailure(dir, "the browser did not return an extension id");
    }
    return result.id;
  } catch (error) {
    if (error instanceof BrowserUseError) throw error;
    throw loadFailure(dir, error instanceof Error ? error.message : String(error), error);
  } finally {
    await session.detach().catch(() => undefined);
  }
}
