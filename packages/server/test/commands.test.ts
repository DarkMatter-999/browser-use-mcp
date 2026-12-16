import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonClient } from "../src/client/daemon-client";
import { resolveBrowserConfig, resolveExtensionsDir, resolvePaths } from "../src/config";
import { ExtensionStore } from "../src/extensions/store";
import { type Io, run } from "../src/main";
import { startInProcessDaemon } from "./helpers/in-process-daemon";

type Daemon = Awaited<ReturnType<typeof startInProcessDaemon>>;
let daemon: Daemon | undefined;
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (t) => out.push(t), err: (t) => err.push(t) };
  return { io, text: () => out.join(""), errText: () => err.join("") };
}
const noAutostart = (options: Parameters<typeof DaemonClient.connect>[0]) =>
  DaemonClient.connect({ ...options, autostart: false });
const deps = (d: Daemon) => ({ paths: d.paths, connect: noAutostart });

describe("pair", () => {
  it("prints a formatted pairing code from the daemon", async () => {
    daemon = await startInProcessDaemon();
    const c = capture();
    expect(await run(["pair"], c.io, deps(daemon))).toBe(0);
    expect(c.text()).toMatch(
      /Enter this code in the Browser Use extension popup: [A-Z2-9]{4}-[A-Z2-9]{4}/,
    );
    expect(c.text()).toContain("expires in 5 minutes");
  });

  it("--reset rotates the token first", async () => {
    daemon = await startInProcessDaemon();
    const c = capture();
    await run(["pair", "--reset"], c.io, deps(daemon));
    expect(daemon.rotations).toBe(1);
    expect(c.text()).toContain("Token rotated");
  });
});

describe("status", () => {
  it("prints daemon, extension and tabs", async () => {
    daemon = await startInProcessDaemon();
    daemon.backend.tabs = [{ tabId: 5, url: "https://a/", title: "A" }];
    const c = capture();
    expect(await run(["status"], c.io, deps(daemon))).toBe(0);
    expect(c.text()).toMatch(/Daemon: running \(v1\.0\.0, pid \d+\)/);
    expect(c.text()).toContain("Extension: connected");
    expect(c.text()).toContain("5");
  });

  it("prints actual mode, configured profile, browser and startup fallback", async () => {
    daemon = await startInProcessDaemon("1.0.0", {
      backendKind: "headless",
      browserConfig: { mode: "auto", profile: "guest" },
      browserName: "Chromium",
      fallbackReason: "Extension unavailable at startup; selected headless mode.",
    });
    const c = capture();
    expect(
      await run(["status"], c.io, {
        ...deps(daemon),
        env: { BROWSER_USE_MODE: "auto", BROWSER_USE_PROFILE: "guest" },
      }),
    ).toBe(0);
    expect(c.text()).toContain("Mode: headless (requested: auto)");
    expect(c.text()).toContain("Profile: guest");
    expect(c.text()).toContain("Browser: Chromium");
    expect(c.text()).toContain("Fallback: Extension unavailable at startup");
    expect(c.text()).toContain("Extension: not used (headless mode)");
  });

  it("explains that a disconnected extension is expected while no tabs are connected", async () => {
    daemon = await startInProcessDaemon();
    daemon.backend.connected = false;
    const c = capture();
    expect(await run(["status"], c.io, deps(daemon))).toBe(0);
    expect(c.text()).toMatch(/Extension: not connected \(it connects while a tab is connected/);
  });

  it("--json prints the status object", async () => {
    daemon = await startInProcessDaemon();
    const c = capture();
    await run(["status", "--json"], c.io, deps(daemon));
    expect(JSON.parse(c.text())).toMatchObject({ mode: "extension", daemonVersion: "1.0.0" });
  });

  it("says the daemon is not running (exit 0) when nothing listens", async () => {
    daemon = await startInProcessDaemon();
    const paths = daemon.paths;
    await daemon.server.close();
    const c = capture();
    expect(await run(["status"], c.io, { paths, connect: noAutostart })).toBe(0);
    expect(c.text()).toContain("Daemon: not running");
  });
});

describe("stop", () => {
  it("shuts the daemon down", async () => {
    daemon = await startInProcessDaemon();
    const c = capture();
    expect(await run(["stop"], c.io, deps(daemon))).toBe(0);
    expect(c.text()).toContain("Daemon stopped.");
    expect(daemon.shutdowns).toBe(1);
  });

  it("is a no-op when not running", async () => {
    daemon = await startInProcessDaemon();
    const paths = daemon.paths;
    await daemon.server.close();
    const c = capture();
    await run(["stop"], c.io, { paths, connect: noAutostart });
    expect(c.text()).toContain("Daemon was not running.");
  });
});

describe("doctor", () => {
  it("reports ok for a running daemon and flags a missing extension connection", async () => {
    daemon = await startInProcessDaemon();
    daemon.backend.connected = false;
    const c = capture();
    const code = await run(["doctor"], c.io, deps(daemon));
    expect(c.text()).toMatch(/ok\s+node/);
    expect(c.text()).toMatch(/ok\s+daemon/);
    expect(c.text()).toMatch(
      /warn\s+extension\s+not connected \(normal while no tabs are connected\)/,
    );
    expect(c.text()).toMatch(
      /fix: Connect a tab from the Browser Use popup.*Let the agent open tabs/,
    );
    expect(c.text()).not.toMatch(/fail\s+extension/);
    expect(code).toBe(0);
  });

  it("checks browser discovery for headless mode without warning about the unused extension", async () => {
    const env = {
      BROWSER_USE_MODE: "headless",
      BROWSER_USE_CHROME_PATH: "/missing/browser-use-test-browser",
    };
    daemon = await startInProcessDaemon("1.0.0", {
      backendKind: "headless",
      browserConfig: resolveBrowserConfig(env),
    });
    const c = capture();
    const code = await run(["doctor"], c.io, {
      ...deps(daemon),
      env,
    });

    expect(c.text()).toMatch(/fail\s+browser/);
    expect(c.text()).toContain("BROWSER_USE_CHROME_PATH");
    expect(c.text()).toContain("not used (headless mode)");
    expect(c.text()).not.toMatch(/warn\s+extension\s+not connected/);
    expect(code).toBe(1);
  });

  it("fails (exit 1) with a fix when the state dir is unusable", async () => {
    daemon = await startInProcessDaemon();
    const bad = { ...daemon.paths, home: "/proc/definitely-not-writable/bu" };
    const c = capture();
    const code = await run(["doctor"], c.io, { paths: bad, connect: noAutostart });
    expect(c.text()).toMatch(/fail\s+state-dir/);
    expect(code).toBe(1);
  });

  it("fails when something else owns the bridge port and no daemon runs", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as net.AddressInfo).port;
    const home = await mkdtemp(join(tmpdir(), "bu-"));
    const c = capture();
    const code = await run(["doctor"], c.io, {
      paths: resolvePaths({ BROWSER_USE_HOME: home }),
      env: { BROWSER_USE_PORT: String(port) },
      connect: noAutostart,
    });
    expect(c.text()).toMatch(/fail\s+port/);
    expect(c.text()).toContain("BROWSER_USE_PORT");
    expect(code).toBe(1);
    blocker.close();
    await rm(home, { recursive: true, force: true });
  });
});

describe("doctor: extensions", () => {
  async function seeded(names: string[], disabled: string[] = []) {
    daemon = await startInProcessDaemon();
    const source = await mkdtemp(join(tmpdir(), "bu-doctor-src-"));
    const store = new ExtensionStore(resolveExtensionsDir(daemon.paths));
    const ids: string[] = [];
    for (const name of names) {
      const dir = join(source, name);
      await mkdir(dir);
      await writeFile(
        join(dir, "manifest.json"),
        JSON.stringify({ manifest_version: 3, name, version: "1.0.0" }),
      );
      const { entry } = await store.add({
        source: { kind: "directory", path: dir },
        name,
        grantSiteAccess: false,
      });
      ids.push(entry.id);
    }
    for (const name of disabled) await store.setEnabled(name, false);
    await rm(source, { recursive: true, force: true });
    return { daemon, ids };
  }

  const doctor = async (d: Daemon, env: NodeJS.ProcessEnv = {}) => {
    const c = capture();
    const code = await run(["doctor"], c.io, { ...deps(d), env });
    return { text: c.text(), code };
  };

  it("prints no extensions line when nothing is installed", async () => {
    daemon = await startInProcessDaemon();
    const { text } = await doctor(daemon, { BROWSER_USE_MODE: "headless" });
    expect(text).not.toMatch(/extensions\s/);
  });

  it("reports the enabled count and ids in launch mode", async () => {
    const { daemon: d, ids } = await seeded(["one", "two", "three"], ["three"]);
    const { text, code } = await doctor(d, { BROWSER_USE_MODE: "headless" });
    expect(text).toMatch(/ok\s+extensions\s+2 enabled/);
    expect(text).toContain(ids[0]);
    expect(text).toContain(ids[1]);
    expect(text).not.toContain(ids[2]);
    expect(code).not.toBe(2);
  });

  it("says when every installed extension is disabled", async () => {
    const { daemon: d } = await seeded(["one"], ["one"]);
    const { text } = await doctor(d, { BROWSER_USE_MODE: "headless" });
    expect(text).toMatch(/ok\s+extensions\s+0 enabled \(1 installed\)/);
  });

  it("warns that extensions are ignored with the guest profile", async () => {
    const { daemon: d } = await seeded(["one"]);
    const { text } = await doctor(d, {
      BROWSER_USE_MODE: "headless",
      BROWSER_USE_PROFILE: "guest",
    });
    expect(text).toMatch(/warn\s+extensions\s+.*ignored with the guest profile/);
    expect(text).toContain("BROWSER_USE_PROFILE=default");
  });

  it("warns that extension control is launch mode only when the mode is extension", async () => {
    const { daemon: d } = await seeded(["one"]);
    const { text } = await doctor(d, { BROWSER_USE_MODE: "extension" });
    expect(text).toMatch(/warn\s+extensions\s+.*launch mode only/);
    expect(text).toContain("BROWSER_USE_MODE=headless");
  });

  it("warns, rather than failing, when the extension index is unreadable", async () => {
    const { daemon: d } = await seeded(["one"]);
    await writeFile(join(resolveExtensionsDir(d.paths), "extensions.json"), "{broken");
    const { text } = await doctor(d, { BROWSER_USE_MODE: "headless" });
    expect(text).toMatch(/warn\s+extensions\s+.*extensions\.json/);
  });
});

describe("daemon command", () => {
  it("invokes the injected runDaemon", async () => {
    let started = false;
    const c = capture();
    const code = await run(["daemon"], c.io, {
      runDaemon: () => {
        started = true;
        return Promise.resolve();
      },
    });
    expect(code).toBe(0);
    expect(started).toBe(true);
  });
});

describe("unknown command", () => {
  it("exits 2", async () => {
    const c = capture();
    expect(await run(["bogus"], c.io)).toBe(2);
    expect(c.errText()).toContain("Unknown command: bogus");
  });
});
