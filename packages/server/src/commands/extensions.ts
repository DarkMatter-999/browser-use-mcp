import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { BrowserUseError } from "@browser-use/protocol";
import { resolveExtensionsDir } from "../config";
import { downloadCrx, parseStoreReference } from "../extensions/download";
import { type AddSource, type ExtensionEntry, ExtensionStore } from "../extensions/store";
import type { CommandContext } from "./context";

const USAGE = `Usage: browseruse-mcp extensions <command>

Commands:
  add <path|.crx|store-url|id> [--name <name>] [--grant-site-access]
  list [--json]
  remove <name|id>
  enable <name|id>
  disable <name|id>
`;
const RESTART = "Restart the daemon (browseruse-mcp stop) to apply.\n";
const MAX_CRX_FILE_BYTES = 100 * 1024 * 1024;

export interface ExtensionsDeps {
  fetch?: typeof fetch;
}

function usage(ctx: CommandContext, problem?: string): number {
  if (problem !== undefined) ctx.io.err(`${problem}\n`);
  ctx.io.err(USAGE);
  return 2;
}

function table(entries: ExtensionEntry[]): string {
  const rows = [
    ["NAME", "EXTENSION", "VERSION", "ID", "STATE", "SITE ACCESS"],
    ...entries.map((entry) => [
      entry.name,
      entry.extensionName,
      entry.version,
      entry.id,
      entry.enabled ? "enabled" : "disabled",
      entry.grantSiteAccess ? "granted" : "default",
    ]),
  ];
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return `${rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .join("\n")}\n`;
}

async function resolveSource(argument: string, deps: ExtensionsDeps): Promise<AddSource> {
  const storeId = parseStoreReference(argument);
  if (storeId !== undefined) {
    const bytes = await downloadCrx(storeId, deps.fetch ? { fetch: deps.fetch } : {});
    return { kind: "crx", bytes, origin: `chrome-web-store:${storeId}` };
  }
  const path = resolve(argument);
  if (argument.toLowerCase().endsWith(".crx")) {
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) {
      throw new BrowserUseError("INVALID_ARGUMENT", `${path} is not a readable file`);
    }
    if (info.size > MAX_CRX_FILE_BYTES) {
      throw new BrowserUseError("INVALID_ARGUMENT", `${path} is larger than 100 MiB`);
    }
    return { kind: "crx", bytes: new Uint8Array(await readFile(path)), origin: path };
  }
  return { kind: "directory", path };
}

async function add(
  ctx: CommandContext,
  store: ExtensionStore,
  args: string[],
  deps: ExtensionsDeps,
): Promise<number> {
  let source: string | undefined;
  let name: string | undefined;
  let grantSiteAccess = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--grant-site-access") {
      grantSiteAccess = true;
    } else if (arg === "--name") {
      name = args[(index += 1)];
      if (name === undefined) return usage(ctx, "--name needs a value");
    } else if (arg.startsWith("-")) {
      return usage(ctx, `Unknown argument: ${arg}`);
    } else if (source === undefined) {
      source = arg;
    } else {
      return usage(ctx, `Unexpected argument: ${arg}`);
    }
  }
  if (source === undefined)
    return usage(ctx, "extensions add needs a path, .crx file, store URL or id");
  const resolved = await resolveSource(source, deps);
  const { entry, permissions } = await store.add({
    source: resolved,
    ...(name === undefined ? {} : { name }),
    grantSiteAccess,
  });
  const lines = [
    `Added ${entry.extensionName} ${entry.version} as "${entry.name}"`,
    `  id: ${entry.id}`,
    `  site access: ${grantSiteAccess ? "granted (optional host permissions made required)" : "default"}`,
    "  permissions:",
    ...(permissions.length > 0 ? permissions.map((line) => `    ${line}`) : ["    (none)"]),
  ];
  ctx.io.out(`${lines.join("\n")}\n${RESTART}`);
  return 0;
}

export async function runExtensions(
  ctx: CommandContext,
  args: string[],
  deps: ExtensionsDeps = {},
): Promise<number> {
  const [command, ...rest] = args;
  const store = new ExtensionStore(resolveExtensionsDir(ctx.paths));
  try {
    switch (command) {
      case "add":
        return await add(ctx, store, rest, deps);
      case "list": {
        const unknown = rest.find((arg) => arg !== "--json");
        if (unknown !== undefined) return usage(ctx, `Unknown argument: ${unknown}`);
        const entries = await store.list();
        if (rest.includes("--json")) {
          ctx.io.out(`${JSON.stringify(entries, null, 2)}\n`);
        } else if (entries.length === 0) {
          ctx.io.out("No extensions installed.\n");
        } else {
          ctx.io.out(table(entries));
        }
        return 0;
      }
      case "remove":
      case "enable":
      case "disable": {
        const [target, ...extra] = rest;
        if (target === undefined) return usage(ctx, `extensions ${command} needs a name or id`);
        if (extra.length > 0) return usage(ctx, `Unexpected argument: ${extra[0]}`);
        if (command === "remove") {
          await store.remove(target);
          ctx.io.out(`Removed ${target}.\n${RESTART}`);
        } else {
          const entry = await store.setEnabled(target, command === "enable");
          ctx.io.out(`${command === "enable" ? "Enabled" : "Disabled"} ${entry.name}.\n${RESTART}`);
        }
        return 0;
      }
      default:
        return usage(
          ctx,
          command === undefined ? undefined : `Unknown extensions command: ${command}`,
        );
    }
  } catch (error) {
    if (error instanceof BrowserUseError) {
      ctx.io.err(`${error.message}${error.hint ? `\n${error.hint}` : ""}\n`);
      return 1;
    }
    throw error;
  }
}
