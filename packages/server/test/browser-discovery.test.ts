import { describe, expect, it } from "vitest";
import { brandOf, discoverBrowser, discoverBrowsers } from "../src/daemon/browser-discovery";

describe("discoverBrowser", () => {
  it("uses the configured executable override before platform discovery", async () => {
    const result = await discoverBrowser(
      "linux",
      { BROWSER_USE_CHROME_PATH: "/opt/chrome/custom-browser" },
      { isExecutable: (path) => Promise.resolve(path === "/opt/chrome/custom-browser") },
    );

    expect(result).toEqual({
      executablePath: "/opt/chrome/custom-browser",
      browserName: "configured browser",
    });
  });

  it("finds a known local Chromium candidate without launching or installing it", async () => {
    const checked: string[] = [];
    const result = await discoverBrowser(
      "linux",
      {},
      {
        isExecutable: (path) => {
          checked.push(path);
          return Promise.resolve(path === "/usr/bin/chromium");
        },
      },
    );

    expect(result).toEqual({ executablePath: "/usr/bin/chromium", browserName: "Chromium" });
    expect(checked).toContain("/usr/bin/chromium");
  });

  it("reports an actionable error when no local browser is found", async () => {
    await expect(
      discoverBrowser("linux", {}, { isExecutable: () => Promise.resolve(false) }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/No supported browser found/i) as string,
      hint: expect.stringMatching(/install Chromium|BROWSER_USE_CHROME_PATH/i) as string,
    });
  });

  it("rejects a missing configured executable instead of silently discovering another", async () => {
    await expect(
      discoverBrowser(
        "linux",
        { BROWSER_USE_CHROME_PATH: "/missing/chrome" },
        { isExecutable: () => Promise.resolve(false) },
      ),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/configured browser/i) as string,
    });
  });
});

describe("brandOf", () => {
  it("maps each display name to a brand", () => {
    const of = (browserName: string) => brandOf({ executablePath: "/x", browserName });
    expect(of("Google Chrome")).toBe("chrome");
    expect(of("Chromium")).toBe("chromium");
    expect(of("Microsoft Edge")).toBe("edge");
    expect(of("Brave")).toBe("brave");
    expect(of("configured browser")).toBe("custom");
  });
});

describe("discoverBrowsers", () => {
  const only = (...paths: string[]) => ({
    isExecutable: (path: string) => Promise.resolve(paths.includes(path)),
  });

  it("returns one entry per brand even when two Chrome paths exist", async () => {
    const result = await discoverBrowsers(
      "linux",
      {},
      only("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"),
    );
    expect(result).toEqual([
      { executablePath: "/usr/bin/google-chrome", browserName: "Google Chrome" },
      { executablePath: "/usr/bin/chromium", browserName: "Chromium" },
    ]);
  });

  it("lists custom first when the override is executable", async () => {
    const result = await discoverBrowsers(
      "linux",
      { BROWSER_USE_CHROME_PATH: "/opt/b" },
      only("/opt/b", "/usr/bin/chromium"),
    );
    expect(result.map((browser) => brandOf(browser))).toEqual(["custom", "chromium"]);
  });

  it("ignores an override that is not executable", async () => {
    const result = await discoverBrowsers(
      "linux",
      { BROWSER_USE_CHROME_PATH: "/missing" },
      only("/usr/bin/chromium"),
    );
    expect(result.map((browser) => brandOf(browser))).toEqual(["chromium"]);
  });

  it("returns an empty list when nothing is installed", async () => {
    await expect(discoverBrowsers("linux", {}, only())).resolves.toEqual([]);
  });
});
