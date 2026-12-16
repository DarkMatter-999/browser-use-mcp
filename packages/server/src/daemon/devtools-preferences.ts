import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Docks DevTools at the bottom so a panel gets a wide viewport. Best effort: a missing profile is
 * seeded, an unparsable or unexpected file is left exactly as it is, and write errors are swallowed
 * (the dock position is cosmetic).
 */
export async function prepareDevToolsPreferences(profileDir: string): Promise<void> {
  const directory = join(profileDir, "Default");
  const file = join(directory, "Preferences");
  try {
    let prefs: Record<string, unknown> = {};
    const existing = await readFile(file, "utf8").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (existing !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(existing);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      prefs = parsed;
    }
    const devtools = prefs.devtools ?? {};
    if (!isRecord(devtools)) return;
    const preferences = devtools.preferences ?? {};
    if (!isRecord(preferences)) return;
    const merged = {
      ...prefs,
      devtools: { ...devtools, preferences: { ...preferences, currentDockState: '"bottom"' } },
    };
    await mkdir(directory, { recursive: true });
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(merged), { mode: 0o600 });
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  } catch {
    // Cosmetic only.
  }
}
