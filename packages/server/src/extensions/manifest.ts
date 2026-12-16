import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BrowserUseError } from "@browser-use/protocol";

export interface Manifest {
  name: string;
  version: string;
  [key: string]: unknown;
}

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_MESSAGES_BYTES = 2 * 1024 * 1024;
const LOCALE = /^[A-Za-z0-9_-]{1,32}$/;
const MESSAGE_KEY = /^[A-Za-z0-9_@]{1,100}$/;

async function readCapped(path: string, maxBytes: number): Promise<string | undefined> {
  const info = await stat(path);
  if (info.size > maxBytes) return undefined;
  return readFile(path, "utf8");
}

export async function readManifest(dir: string): Promise<Manifest> {
  let raw: string | undefined;
  try {
    raw = await readCapped(join(dir, "manifest.json"), MAX_MANIFEST_BYTES);
  } catch {
    throw new BrowserUseError("INVALID_ARGUMENT", `No manifest.json found in ${dir}`, {
      hint: "Point at an unpacked extension directory.",
    });
  }
  if (raw === undefined) {
    throw new BrowserUseError("INVALID_ARGUMENT", `manifest.json in ${dir} is too large`, {
      hint: "Manifests over 1 MiB are refused.",
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BrowserUseError("INVALID_ARGUMENT", `manifest.json in ${dir} is not valid JSON`);
  }
  const manifest = parsed as Partial<Manifest> | null;
  if (
    manifest === null ||
    typeof manifest !== "object" ||
    typeof manifest.name !== "string" ||
    typeof manifest.version !== "string"
  ) {
    throw new BrowserUseError(
      "INVALID_ARGUMENT",
      `manifest.json in ${dir} needs a string "name" and "version"`,
    );
  }
  return manifest as Manifest;
}

export async function writeManifest(dir: string, manifest: Manifest): Promise<void> {
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** The display name, resolving `__MSG_key__` through the default locale's messages. */
export async function manifestName(dir: string, manifest: Manifest): Promise<string> {
  const match = /^__MSG_(.+)__$/.exec(manifest.name);
  if (!match?.[1]) return manifest.name;
  const locale = typeof manifest.default_locale === "string" ? manifest.default_locale : undefined;
  // The locale and key come from the manifest: only plain identifiers may reach the filesystem.
  if (!locale || !LOCALE.test(locale) || !MESSAGE_KEY.test(match[1])) return manifest.name;
  try {
    const raw = await readCapped(
      join(dir, "_locales", locale, "messages.json"),
      MAX_MESSAGES_BYTES,
    );
    if (raw === undefined) return manifest.name;
    const messages = JSON.parse(raw) as Record<string, { message?: unknown } | undefined>;
    const message = Object.hasOwn(messages, match[1]) ? messages[match[1]]?.message : undefined;
    return typeof message === "string" && message !== "" ? message : manifest.name;
  } catch {
    return manifest.name;
  }
}

export function withKey(manifest: Manifest, publicKeyBase64: string): Manifest {
  return { ...manifest, key: publicKeyBase64 };
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/** Makes `optional_host_permissions` required so a headless agent never needs a permission prompt. */
export function withSiteAccess(manifest: Manifest): Manifest {
  const optional = strings(manifest.optional_host_permissions);
  if (optional.length === 0) return manifest;
  const patched: Manifest = {
    ...manifest,
    host_permissions: [...new Set([...strings(manifest.host_permissions), ...optional])],
  };
  delete patched.optional_host_permissions;
  return patched;
}

export function describePermissions(manifest: Manifest): string[] {
  return [
    ...strings(manifest.permissions).map((entry) => `permission: ${entry}`),
    ...strings(manifest.host_permissions).map((entry) => `host: ${entry}`),
    ...strings(manifest.optional_permissions).map((entry) => `optional permission: ${entry}`),
    ...strings(manifest.optional_host_permissions).map((entry) => `optional host: ${entry}`),
  ];
}
