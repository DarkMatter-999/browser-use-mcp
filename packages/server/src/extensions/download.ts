import { BrowserUseError } from "@browser-use/protocol";

/** Chrome version reported to the Web Store update endpoint; it only needs to be recent enough. */
export const STORE_PRODVERSION = "150.0.0.0";

const EXTENSION_ID = /^[a-p]{32}$/;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

/** Accepts a bare extension id or a Chrome Web Store detail URL; anything else is `undefined`. */
export function parseStoreReference(input: string): string | undefined {
  if (EXTENSION_ID.test(input)) return input;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  let detail: string[];
  if (url.hostname === "chromewebstore.google.com" && segments[0] === "detail") {
    detail = segments.slice(1);
  } else if (
    url.hostname === "chrome.google.com" &&
    segments[0] === "webstore" &&
    segments[1] === "detail"
  ) {
    detail = segments.slice(2);
  } else {
    return undefined;
  }
  if (detail.length < 1 || detail.length > 2) return undefined;
  const id = detail[detail.length - 1];
  return id !== undefined && EXTENSION_ID.test(id) ? id : undefined;
}

export interface DownloadDeps {
  fetch?: typeof fetch;
  maxBytes?: number;
}

function tooLarge(maxBytes: number): BrowserUseError {
  return new BrowserUseError(
    "INVALID_ARGUMENT",
    `The extension download is larger than ${Math.floor(maxBytes / (1024 * 1024))} MiB`,
  );
}

/** Downloads the CRX3 package of a Web Store extension. Only called from an explicit `extensions add`. */
export async function downloadCrx(id: string, deps: DownloadDeps = {}): Promise<Uint8Array> {
  if (!EXTENSION_ID.test(id)) {
    throw new BrowserUseError("INVALID_ARGUMENT", `"${id}" is not a valid extension id`);
  }
  const doFetch = deps.fetch ?? fetch;
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;
  const url =
    "https://clients2.google.com/service/update2/crx?response=redirect" +
    `&prodversion=${STORE_PRODVERSION}&acceptformat=crx3&x=id%3D${id}%26uc`;
  let response: Response;
  try {
    response = await doFetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new BrowserUseError("INTERNAL", `Could not reach the Chrome Web Store: ${reason}`, {
      hint: "Check your network connection, or download the extension and add the .crx file or its directory instead.",
      cause: error,
    });
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new BrowserUseError(
      "INVALID_ARGUMENT",
      `The Chrome Web Store returned HTTP ${response.status} for extension ${id}`,
      { hint: "Check the id or URL. Some extensions are not downloadable." },
    );
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge(maxBytes);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge(maxBytes);
      }
      chunks.push(value);
    }
  }
  if (total === 0) {
    throw new BrowserUseError(
      "INVALID_ARGUMENT",
      `The Chrome Web Store returned an empty download for extension ${id} (HTTP ${response.status})`,
    );
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
