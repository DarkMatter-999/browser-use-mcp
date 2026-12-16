import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareDevToolsPreferences } from "../src/daemon/devtools-preferences";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function profile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bu-prefs-"));
  tempDirs.push(dir);
  return dir;
}

const file = (dir: string) => join(dir, "Default", "Preferences");

describe("prepareDevToolsPreferences", () => {
  it("creates the preferences file with a bottom dock when absent", async () => {
    const dir = await profile();
    await prepareDevToolsPreferences(dir);
    const prefs = JSON.parse(await readFile(file(dir), "utf8")) as unknown;
    expect(prefs).toEqual({ devtools: { preferences: { currentDockState: '"bottom"' } } });
    expect(await readdir(join(dir, "Default"))).toEqual(["Preferences"]);
  });

  it("merges into an existing file, keeping unrelated keys and other devtools preferences", async () => {
    const dir = await profile();
    await mkdir(join(dir, "Default"));
    await writeFile(
      file(dir),
      JSON.stringify({
        browser: { theme: 1 },
        devtools: { preferences: { currentDockState: '"right"', panel: '"elements"' }, other: 1 },
      }),
    );
    await prepareDevToolsPreferences(dir);
    expect(JSON.parse(await readFile(file(dir), "utf8"))).toEqual({
      browser: { theme: 1 },
      devtools: { preferences: { currentDockState: '"bottom"', panel: '"elements"' }, other: 1 },
    });
  });

  it("adds the devtools section when the file has other content only", async () => {
    const dir = await profile();
    await mkdir(join(dir, "Default"));
    await writeFile(file(dir), JSON.stringify({ a: 1 }));
    await prepareDevToolsPreferences(dir);
    expect(JSON.parse(await readFile(file(dir), "utf8"))).toEqual({
      a: 1,
      devtools: { preferences: { currentDockState: '"bottom"' } },
    });
  });

  it("leaves unparsable or non-object files byte-identical and does not throw", async () => {
    for (const content of [
      "{not json",
      "[]",
      "null",
      '"text"',
      '{"devtools":5}',
      '{"devtools":{"preferences":5}}',
    ]) {
      const dir = await profile();
      await mkdir(join(dir, "Default"));
      await writeFile(file(dir), content);
      await expect(prepareDevToolsPreferences(dir)).resolves.toBeUndefined();
      expect(await readFile(file(dir), "utf8"), content).toBe(content);
    }
  });

  it("never throws when the profile directory cannot be written", async () => {
    const dir = await profile();
    await writeFile(join(dir, "Default"), "i am a file, not a directory");
    await expect(prepareDevToolsPreferences(dir)).resolves.toBeUndefined();
  });

  it("leaves no temporary files behind", async () => {
    const dir = await profile();
    await prepareDevToolsPreferences(dir);
    await prepareDevToolsPreferences(dir);
    expect(await readdir(join(dir, "Default"))).toEqual(["Preferences"]);
  });
});
