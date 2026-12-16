import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rmdir,
  rm,
  stat,
  copyFile,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { BrowserUseError } from "@browser-use/protocol";
import { z } from "zod";
import { extractZip, parseCrx3 } from "./crx";
import { extensionIdFromPublicKey, generateExtensionKey } from "./extension-id";
import {
  describePermissions,
  type Manifest,
  manifestName,
  readManifest,
  withKey,
  withSiteAccess,
  writeManifest,
} from "./manifest";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EXTENSION_ID = /^[a-p]{32}$/;
const MAX_COPY_FILES = 10_000;
const MAX_COPY_BYTES = 200 * 1024 * 1024;

const entrySchema = z.object({
  name: z.string().regex(NAME),
  id: z.string().regex(EXTENSION_ID),
  extensionName: z.string(),
  version: z.string(),
  source: z.string(),
  enabled: z.boolean(),
  grantSiteAccess: z.boolean(),
});
const indexSchema = z.object({ version: z.literal(1), extensions: z.array(entrySchema) });

export type ExtensionEntry = z.infer<typeof entrySchema>;

export interface LoadedExtension {
  id: string;
  name: string;
  version: string;
  dir: string;
  grantSiteAccess: boolean;
}

export type AddSource =
  { kind: "directory"; path: string } | { kind: "crx"; bytes: Uint8Array; origin: string };

export interface AddExtensionInput {
  source: AddSource;
  name?: string;
  grantSiteAccess: boolean;
}

function invalid(message: string, hint?: string): BrowserUseError {
  return new BrowserUseError("INVALID_ARGUMENT", message, hint === undefined ? {} : { hint });
}

function slug(displayName: string): string {
  const cleaned = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return cleaned === "" ? "extension" : cleaned;
}

/** Copies regular files and directories; symbolic links and special files are skipped, never followed. */
async function copyTree(source: string, dest: string): Promise<void> {
  let files = 0;
  let bytes = 0;
  const walk = async (from: string, to: string): Promise<void> => {
    await mkdir(to, { recursive: true });
    for (const name of await readdir(from)) {
      const src = join(from, name);
      const info = await lstat(src);
      if (info.isDirectory()) {
        await walk(src, join(to, name));
      } else if (info.isFile()) {
        files += 1;
        bytes += info.size;
        if (files > MAX_COPY_FILES || bytes > MAX_COPY_BYTES) {
          throw invalid(
            "The extension directory is too large",
            "Remove build artifacts and retry.",
          );
        }
        await copyFile(src, join(to, name));
      }
    }
  };
  await walk(source, dest);
}

export class ExtensionStore {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  get #indexPath(): string {
    return join(this.#dir, "extensions.json");
  }

  async list(): Promise<ExtensionEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.#indexPath, "utf8");
    } catch {
      return [];
    }
    const corrupt = (): BrowserUseError =>
      invalid(
        `The extension index ${this.#indexPath} is not valid`,
        `Fix or delete ${this.#indexPath}, then re-add your extensions.`,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw corrupt();
    }
    const result = indexSchema.safeParse(parsed);
    if (!result.success) throw corrupt();
    return result.data.extensions;
  }

  async add(input: AddExtensionInput): Promise<{ entry: ExtensionEntry; permissions: string[] }> {
    if (input.name !== undefined && !NAME.test(input.name)) {
      throw invalid(
        `Invalid extension name "${input.name}"`,
        "Use lowercase letters, digits and dashes (up to 64 characters, not starting with a dash).",
      );
    }
    const existing = await this.list();
    const createdDir = (await stat(this.#dir).catch(() => undefined)) === undefined;
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(this.#dir, ".staging-"));
    let finalDir: string | undefined;
    let added = false;
    try {
      let manifest: Manifest;
      let publicKeyBase64: string;
      let id: string;
      let origin: string;
      if (input.source.kind === "directory") {
        origin = input.source.path;
        const info = await stat(origin).catch(() => undefined);
        if (!info?.isDirectory()) throw invalid(`${origin} is not a directory`);
        await copyTree(origin, staging);
        manifest = await readManifest(staging);
        if (typeof manifest.key === "string") {
          const der = Buffer.from(manifest.key, "base64");
          if (der.length < 32) throw invalid("The manifest key is not a valid base64 public key");
          publicKeyBase64 = manifest.key;
          id = extensionIdFromPublicKey(der);
        } else {
          ({ publicKeyBase64, id } = generateExtensionKey());
        }
      } else {
        origin = input.source.origin;
        const crx = parseCrx3(input.source.bytes);
        await extractZip(crx.zip, staging);
        manifest = await readManifest(staging);
        publicKeyBase64 = Buffer.from(crx.publicKey).toString("base64");
        id = crx.id;
      }
      manifest = withKey(manifest, publicKeyBase64);
      if (input.grantSiteAccess) manifest = withSiteAccess(manifest);
      const displayName = await manifestName(staging, manifest);
      const name = input.name ?? slug(displayName);
      if (existing.some((entry) => entry.name === name)) {
        throw invalid(
          `An extension named "${name}" is already installed`,
          "Use --name or remove it first.",
        );
      }
      if (existing.some((entry) => entry.id === id)) {
        throw invalid("That extension is already installed", "Remove it first to replace it.");
      }
      await writeManifest(staging, manifest);
      finalDir = join(this.#dir, name);
      if (await stat(finalDir).catch(() => undefined)) {
        throw invalid(`${finalDir} already exists`, "Remove the leftover directory or use --name.");
      }
      await rename(staging, finalDir);
      const entry: ExtensionEntry = {
        name,
        id,
        extensionName: displayName,
        version: manifest.version,
        source: origin,
        enabled: true,
        grantSiteAccess: input.grantSiteAccess,
      };
      try {
        await this.#writeIndex([...existing, entry]);
      } catch (error) {
        await rm(finalDir, { recursive: true, force: true });
        throw error;
      }
      added = true;
      return { entry, permissions: describePermissions(manifest) };
    } finally {
      await rm(staging, { recursive: true, force: true });
      // A failed first add leaves nothing behind, not even the empty directory it had to create.
      if (!added && createdDir) await rmdir(this.#dir).catch(() => undefined);
    }
  }

  async remove(nameOrId: string): Promise<void> {
    const entries = await this.list();
    const entry = this.#find(entries, nameOrId);
    await this.#writeIndex(entries.filter((other) => other !== entry));
    await rm(join(this.#dir, entry.name), { recursive: true, force: true });
  }

  async setEnabled(nameOrId: string, enabled: boolean): Promise<ExtensionEntry> {
    const entries = await this.list();
    const entry = this.#find(entries, nameOrId);
    const updated = { ...entry, enabled };
    await this.#writeIndex(entries.map((other) => (other === entry ? updated : other)));
    return updated;
  }

  /** Enabled extensions whose directory still exists. */
  async loaded(): Promise<LoadedExtension[]> {
    const loaded: LoadedExtension[] = [];
    for (const entry of await this.list()) {
      if (!entry.enabled) continue;
      const dir = join(this.#dir, entry.name);
      if (!(await stat(dir).catch(() => undefined))?.isDirectory()) continue;
      loaded.push({
        id: entry.id,
        name: entry.extensionName,
        version: entry.version,
        dir,
        grantSiteAccess: entry.grantSiteAccess,
      });
    }
    return loaded;
  }

  #find(entries: ExtensionEntry[], nameOrId: string): ExtensionEntry {
    const entry = entries.find((other) => other.name === nameOrId || other.id === nameOrId);
    if (!entry) {
      throw invalid(
        `No installed extension matches "${nameOrId}"`,
        "Run `browseruse-mcp extensions list` to see installed extensions.",
      );
    }
    return entry;
  }

  async #writeIndex(entries: ExtensionEntry[]): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await chmod(this.#dir, 0o700).catch(() => undefined);
    const temp = `${this.#indexPath}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify({ version: 1, extensions: entries }, null, 2)}\n`, {
        mode: 0o600,
      });
      await rename(temp, this.#indexPath);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }
}
