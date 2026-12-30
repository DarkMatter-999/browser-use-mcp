# Browser Use MCP

Let an AI agent control a browser through an
[MCP](https://modelcontextprotocol.io) server. Use the extension to connect tabs in your existing
browser, or launch a separate headless browser with its own Browser Use profile. The agent can read
pages, click, type, upload and download files, handle dialogs, and inspect console and network
activity.

> **Status: pre-release.** It is built and tested, but not published yet. Today you run it from a
> local build (see [Install](#install)).

## How it works

```
 MCP client ──stdio──▶ browseruse-mcp ──local socket──▶ background daemon ──┬──WebSocket──▶ extension ──CDP──▶ your tabs
 (Claude, Cursor, …)   (one per client)                  (shared, auto-started) └──private pipe──▶ launched Chromium
```

- Each MCP client starts its own thin `browseruse-mcp` process. They all share one background daemon,
  which starts on demand and exits when idle.
- The extension drives tabs with the Chrome debugger protocol, restricted to an explicit allowlist of
  methods.
- Launch mode controls a separate local browser over a private CDP pipe; it never attaches to your
  everyday browser profile.
- You stay in control: the extension connects to the daemon only while you have a tab connected (or
  you turn on the setting that lets the agent open tabs).

## Requirements

- Node.js 22 or newer
- pnpm (to build from source)
- A Chromium-based browser: Chrome, Chromium, Edge or Brave

## Install

```sh
git clone https://github.com/DarkMatter-999/browser-use-mcp.git && cd browser-use-mcp
pnpm install
pnpm build
```

### 1. Load the extension

1. Open `chrome://extensions` (or `brave://extensions`, `edge://extensions`) and turn on **Developer mode**.
2. Choose **Load unpacked** and select `packages/extension/dist`.

The extension has a fixed ID (`ongnlibadmoldpeiajghjilemklmkldc`); the daemon only accepts connections
from that origin.

### 2. Pair it

```sh
pnpm pair
```

This prints an 8-character, single-use code that expires after 5 minutes. Click the extension icon and
enter it. Pairing stores a token in the extension and `~/.browser-use/token` on this machine.

### 3. Connect a tab

Open the page you want the agent to use, click the extension icon, and press **Connect**. The popup
shows how many tabs are connected. Tabs the agent opens itself join a "Browser Use" tab group
automatically.

By default nothing is connected, and the extension holds no connection to the daemon. If you want the
agent to be able to open tabs on its own, open the popup's **Settings** and turn on
**Let the agent open tabs (keep connected)**. It is off by default.

### 4. Add the server to your MCP client

Use the absolute path to `packages/server/dist/cli.js` in your checkout. With no arguments it starts
the MCP server on stdio.

**Claude Code**

```sh
claude mcp add browser-use -- node /absolute/path/to/browseruse/packages/server/dist/cli.js
```

Add `--scope user` to make it available in every project. Restart the session, then check `/mcp`.

**opencode** (`opencode.json`)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "browser-use": {
      "type": "local",
      "command": ["node", "/absolute/path/to/browseruse/packages/server/dist/cli.js"],
      "enabled": true
    }
  }
}
```

**Cursor / Claude Desktop / other stdio clients**

```json
{
  "mcpServers": {
    "browser-use": {
      "command": "node",
      "args": ["/absolute/path/to/browseruse/packages/server/dist/cli.js"]
    }
  }
}
```

Several clients can be configured at once; they share the same daemon.

## Tools

All tools are named `browser_*`. Tools that act on an element accept a `ref` from `browser_snapshot`
**or** a CSS `selector`.

| Area                | Tools                                                                                                                                                                                         |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status and tabs     | `browser_status`, `browser_tabs`, `browser_open_tab`, `browser_close_tab`                                                                                                                     |
| Multiple browsers   | `browser_launch`, `browser_browsers`, `browser_close_browser` (see [Multiple browsers](#multiple-browsers))                                                                                   |
| Navigation          | `browser_navigate`, `browser_reload`, `browser_back`, `browser_forward`, `browser_stop`, `browser_wait`                                                                                       |
| Reading the page    | `browser_snapshot` (compact accessibility tree with refs), `browser_dom_snapshot`, `browser_accessibility_snapshot`, `browser_query`, `browser_screenshot`, `browser_pdf`, `browser_evaluate` |
| Interaction         | `browser_click`, `browser_type`, `browser_fill`, `browser_select`, `browser_hover`, `browser_focus`, `browser_scroll`, `browser_press_key`, `browser_drag`                                    |
| Files and dialogs   | `browser_upload`, `browser_downloads`, `browser_handle_dialog`                                                                                                                                |
| Diagnostics         | `browser_console`, `browser_network`, `browser_clear_diagnostics`, `browser_performance`, `browser_trace`                                                                                     |
| Storage and context | `browser_cookies`, `browser_storage`, `browser_emulate`, `browser_reset_emulation`                                                                                                            |
| Extensions          | `browser_extensions`, `browser_devtools_open`, `browser_extension_open` (launch mode only, see [Controlling extensions](#controlling-extensions-launch-mode-only))                            |

Things worth knowing:

- **Dialogs.** If a page opens an alert, confirm, prompt or "leave site?" dialog, other commands on
  that tab fail with `DIALOG_OPEN` until the agent calls `browser_handle_dialog`.
- **Console and network** are recorded from the first `browser_console` or `browser_network` call on a
  tab, so call them before the action you want to observe.
- **Background tabs.** Browsers ignore input to hidden tabs, so acting on a background tab switches to it
  (the window is not raised).
- **Pointer overlay.** A small pointer shows where the agent is clicking. Set `BROWSER_USE_POINTER=0` to
  turn it off.
- **Cross-origin iframes** are not included in `browser_snapshot` yet.

## Multiple browsers

Browser Use can control several browsers at once, so headless and visible browsers can run side by
side. The agent decides which to use:

- **The live browser** is your own browser, connected through the extension (the Connect button). Only
  one live browser can be connected at a time.
- **Launched browsers** are started by Browser Use itself, headless or visible. In launch mode
  (`BROWSER_USE_MODE=headless`) the first one is the browser the daemon starts at boot; more are
  started with `browser_launch`.

Tools:

- `browser_browsers` lists the running browsers (id, kind, headless, profile, tab count), the installed
  browser brands, and the launch limit.
- `browser_launch` starts another browser. Pass `browser` (`chrome`, `chromium`, `edge`, `brave` or
  `custom`; the available ones are under `installed`), `headless` (default `true`) and `profile`
  (`default` or `guest`). It returns the new browser id.
- `browser_open_tab` takes an optional `browser` id. Without it, the tab opens in the live browser if
  one is connected, otherwise in the first launched browser.
- `browser_close_browser` closes a browser started with `browser_launch`, and its tabs. The live
  browser and the one started at boot cannot be closed this way.

Tab ids are unique across all browsers, so every other tool (`browser_click`, `browser_snapshot` and so
on) works unchanged on any tab. When more than one browser is running, `browser_tabs` shows which
browser each tab belongs to. To move data between browsers, read it from one tab and write it into the
other; nothing moves tabs or sessions for you.

Things worth knowing:

- **Profiles.** Each brand has its own persistent profile (`~/.browser-use/profile` for the default
  brand, `~/.browser-use/profiles/<brand>` for the others), so logins stay separate. Only one running
  browser can use a profile; asking for a second is refused. `guest` is a throwaway profile.
- **Limit.** At most 4 launched browsers run at once (`BROWSER_USE_MAX_BROWSERS`, `0` for unlimited).
  The live browser does not count.
- **Cleanup.** Browsers started with `browser_launch` close 5 minutes after the last MCP client
  disconnects. The browser started at boot, and the live browser, are left alone.
- **Visible browsers** need a display (`DISPLAY` or `WAYLAND_DISPLAY` on Linux); otherwise a
  `headless: false` launch is refused.
- **Extension control** (see below) applies to each launched browser; the live browser has none. Several browsers with extensions need the `browser` argument (or a `tabId`)
  on `browser_extension_open` to say which one.
- **Guest profiles.** Some Chromium builds start a headless guest browser but refuse to open tabs in it;
  prefer `default` profiles for the browsers you want to drive.

## Controlling extensions (launch mode only)

Browser Use can drive other browser extensions, for example to run an extension's DevTools panel or
popup the way you would by hand. This is generic: it works with any extension, and it is just the
ordinary `browser_snapshot`, `browser_click`, `browser_type` and `browser_screenshot` tools pointed at
the extension's panel, popup or page.

**This does not work in extension mode, and most likely cannot.** In extension mode Browser Use
controls tabs in your own browser through the Browser Use extension and `chrome.debugger`. Chrome does
not let that API attach to other extensions' pages, popups or DevTools windows, and Browser Use cannot
install extensions into a browser it did not start. Extension control therefore needs launch mode
(`BROWSER_USE_MODE=headless`), where the daemon starts its own browser, loads the extensions into it,
and talks to it directly. It also needs the `default` profile. The three tools below return
`UNSUPPORTED_CAPABILITY` anywhere else.

### Set up

```sh
# 1. Install an extension: an unpacked directory, a .crx file, a Chrome Web Store URL, or an id.
browseruse-mcp extensions add ./my-extension
browseruse-mcp extensions add https://chromewebstore.google.com/detail/<name>/<id>

# 2. Use launch mode, and restart the daemon so it loads the extension.
#    Add BROWSER_USE_MODE=headless to your MCP server config's env, then:
browseruse-mcp stop

# 3. Check it.
browseruse-mcp extensions list
browseruse-mcp doctor
```

`extensions add` prints the extension's name, version, id and permissions before it finishes. Adding
from the Web Store downloads the package, and only happens when you run that command. Other commands:
`list [--json]`, `remove <name|id>`, `enable <name|id>` and `disable <name|id>`; changes apply the next
time the daemon starts. Extensions are kept under `~/.browser-use/extensions/`. The managed copy gets
a pinned key so its extension id stays the same.

### Sign in once

Launch mode keeps its browser profile in `~/.browser-use/profile`, and extension state (including an
extension's own sign-in) lives there with it. If an extension needs you to sign in, do it once in a
visible window: set `BROWSER_USE_HEADLESS=0` in the MCP server environment, run `browseruse-mcp stop`,
restart your MCP client, sign in to the extension and to any sites you need, then switch back to
headless. The profile is separate from your everyday browser, so your own logins and extension
accounts are not available to it. Whether a given extension keeps its sign-in across restarts is up
to the extension; check yours.

### Tools

- `browser_extensions` lists the loaded extensions with id, name, version, and whether each has a
  popup, an options page or a DevTools page.
- `browser_devtools_open` opens DevTools for a page tab. With `panel` (a panel's name as DevTools
  shows it) it returns a new tab id for that panel; without it, the DevTools window itself.
- `browser_extension_open` opens an extension's `popup`, `options` page or another page (`path` inside
  the extension) and returns a tab id.

The returned tabs appear in `browser_tabs` with a `kind` (`devtools_panel`, `extension_popup` or
`extension_page`), the extension's `extensionId`, and a `parentTabId` where there is one. Closing the
page a panel belongs to closes the panel too.

### Limits and things to know

- **Guest profile.** Extensions are ignored with `BROWSER_USE_PROFILE=guest`; the tools report
  `UNSUPPORTED_CAPABILITY` and `doctor` warns.
- **Site access.** Extensions get the permissions their manifest requests, like in any browser.
  Permissions an extension lists as optional (`optional_host_permissions`) stay off unless you pass
  `--grant-site-access` to `extensions add`, which makes them required in the managed copy so the
  extension can use them without a prompt that nobody can answer.
- **A debugging port is open while extensions are enabled.** Extension control needs a CDP debugging
  port on `127.0.0.1` (random port, loopback only, never reachable from other machines). While at
  least one extension is enabled, any process running on your machine can connect to it and control
  that browser and read everything in it, including its logged-in sessions. With no enabled
  extensions the browser is started exactly as before, with no port. Extensions are also loaded with
  Chrome's `--enable-unsafe-extension-debugging` switch, which Chrome requires before it lets a
  DevTools client load extensions.
- **Extensions are third-party code** running with access to the sites the agent visits. Only add ones
  you trust.
- **How extensions are loaded.** Extensions are loaded after the browser starts, through the DevTools
  pipe (`Extensions.loadUnpacked`), the route Puppeteer documents for stable Chrome now that branded
  Chrome 137 and later ignores `--load-extension`. They are loaded again on every launch.
- **Extensions installed by hand also run.** Browser Use loads only the extensions you added with
  `extensions add` and left enabled. Chrome no longer lets it restrict the browser to that list, so an
  extension you installed yourself into the Browser Use profile (for example from a visible window) also
  runs while at least one managed extension is enabled. With none enabled, all extensions are off.
- **Visible windows.** With `BROWSER_USE_HEADLESS=0`, opening a popup needs the browser window to have
  focus; on Wayland desktops you may need to click the window once. Headless mode does not have this
  problem.
- **First-run pages, terms and upsell dialogs** that an extension opens are not handled for you:
  accepting a third party's terms or signing up for an account is your decision, so do it yourself in
  a visible window.
- **Popups close themselves** when the browser decides they lost focus. The tab then disappears from
  `browser_tabs`; open it again.

## Security model

- The daemon listens on `127.0.0.1` only and accepts WebSocket connections solely from the pinned
  extension origin with the exact `Host` header.
- Authentication uses a 256-bit token (file mode 0600) and single-use pairing codes, compared in
  constant time, with rate limiting on failures.
- The agent only sees tabs you connected, plus tabs it opened itself. `browser_open_tab` accepts only
  `http`, `https` and `about:blank`.
- The extension sends only allowlisted CDP methods, each with validated parameters; cookie and storage
  access is limited to the connected tab's site.
- Cookie values are never returned. Network capture caps body sizes and redacts `Set-Cookie`.
- `browser_launch` starts a browser process, but only from the browsers Browser Use discovers on your
  machine (or `BROWSER_USE_CHROME_PATH`). The agent cannot pass a path or command-line flags, and the
  number of launched browsers is capped.
- Extension control (launch mode only) opens a loopback debugging port while extensions are enabled;
  see [Controlling extensions](#controlling-extensions-launch-mode-only) for what that means.
- The local IPC socket and the state directory (`~/.browser-use`) are owner-only. Anything running as
  your user can talk to the daemon, so treat it like any local credential file. See the design notes
  for the trust model.

Only one live browser (connected through the extension) can be connected at a time. A second one is
refused with a clear message instead of replacing the first. Launched browsers are separate; see
[Multiple browsers](#multiple-browsers).

## Command line

```sh
browseruse-mcp status [--json]   # daemon, extension and connected tabs
browseruse-mcp doctor            # diagnose setup problems and suggest fixes
browseruse-mcp pair [--reset]    # print a pairing code (--reset issues a new token)
browseruse-mcp stop              # stop the background daemon
browseruse-mcp extensions <cmd>  # manage extensions for launch mode (add, list, remove, enable, disable)
browseruse-mcp daemon            # run the daemon in the foreground
```

From a source checkout, run these as `node packages/server/dist/cli.js <command>`.

## Configuration

| Variable                   | Default          | Purpose                                                                             |
| -------------------------- | ---------------- | ----------------------------------------------------------------------------------- |
| `BROWSER_USE_HOME`         | `~/.browser-use` | State directory: token, log, lock, IPC socket                                       |
| `BROWSER_USE_PORT`         | `38241`          | Loopback port for the extension connection                                          |
| `BROWSER_USE_MODE`         | `extension`      | `extension`, `headless`, or `auto`                                                  |
| `BROWSER_USE_PROFILE`      | `default`        | Dedicated persistent profile (`default`) or disposable `guest`                      |
| `BROWSER_USE_HEADLESS`     | `1`              | Launch mode only: `0` opens a visible browser window; must match the running daemon |
| `BROWSER_USE_CHROME_PATH`  | auto-discovered  | Optional path to a local Chrome/Chromium/Edge/Brave executable                      |
| `BROWSER_USE_MAX_BROWSERS` | `4`              | Most launched browsers at once; `0` for unlimited. The live browser does not count  |
| `BROWSER_USE_POINTER`      | on               | Set to `0` to disable the pointer overlay                                           |
| `BROWSER_USE_EXTENSION_ID` | pinned ID        | Override the allowed extension ID (development builds only)                         |

If you change the port, set the same port in the extension (`chrome.storage.local` key `port`).
The daemon log is `~/.browser-use/daemon.log`.

### Browser mode and profile

Set these variables in the MCP server process configuration. For example, in an MCP server config
that supports an `env` object:

```json
{
  "mcpServers": {
    "browser-use": {
      "command": "node",
      "args": ["/absolute/path/to/browseruse/packages/server/dist/cli.js"],
      "env": {
        "BROWSER_USE_MODE": "auto",
        "BROWSER_USE_PROFILE": "default"
      }
    }
  }
}
```

- `extension` (default) controls tabs connected through the extension and never launches a browser.
- `headless` launches a local browser directly; no extension or pairing is required.
- `auto` prefers the extension at daemon startup, then launches headless if the extension is not
  ready within five seconds. It does not switch browsers if the extension disconnects mid-session;
  calls report the disconnect instead.
- `BROWSER_USE_PROFILE=default` automatically creates and retains a dedicated profile under
  `~/.browser-use/profile`, separate from your everyday browser profile. Site logins and state in
  this dedicated profile persist between daemon runs.
- `BROWSER_USE_PROFILE=guest` requests a disposable guest session. Guest mode support varies by
  browser/platform; unsupported combinations produce an error instead of silently using the
  persistent profile.
- Browser Use discovers a local Chrome, Chromium, Edge, or Brave installation. Set
  `BROWSER_USE_CHROME_PATH` to select a specific executable. Browser binaries are not downloaded.
- MCP clients share one daemon. Keep mode/profile settings consistent across clients; to change
  them, run `browseruse-mcp stop` and restart the MCP client with the new settings. A conflicting
  client receives a configuration error rather than silently using the other client's browser.

Headless and guest profiles can behave differently from an established everyday profile on websites.
Headless mode is not a CAPTCHA solver or bypass.

## Troubleshooting

Run `browseruse-mcp doctor` first; it checks the state directory, token, daemon, extension connection
and port, and says what to fix.

| Symptom                                       | Likely cause and fix                                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Popup says **Off**                            | Nothing is connected. Press **Connect** on a tab, or enable the setting that lets the agent open tabs. |
| `BRIDGE_DISCONNECTED` from `browser_open_tab` | No tab is connected and the always-connected setting is off. Connect a tab or turn the setting on.     |
| Popup says **Another browser is connected**   | Another browser with the extension holds the connection. Disconnect its tabs or close it.              |
| Popup says **Local server not reachable**     | The daemon is not running or the port differs. Start your MCP client, or run `browseruse-mcp status`.  |
| "Not paired" or invalid code                  | Run `pnpm pair` (or `browseruse-mcp pair --reset`) and enter the new code in the popup.                |
| `DIALOG_OPEN`                                 | The page has a dialog open. Call `browser_handle_dialog` with `accept` true or false.                  |
| Extension changes not picked up               | Rebuild with `pnpm build`, then reload the extension in `chrome://extensions`.                         |

## Development

```sh
pnpm install
pnpm check        # lint, typecheck, unit tests, build
pnpm test:e2e     # end-to-end suite against real Chromium (build first)
pnpm format       # prettier
```

The repository is a pnpm monorepo:

- `packages/protocol` — wire and IPC message schemas, error codes (bundled into the server)
- `packages/server` — the `browseruse-mcp` CLI, daemon, MCP tools
- `packages/extension` — the Manifest V3 extension (Vite)

The extension must import `src/zod-jitless.ts` before anything that uses the protocol package;
Manifest V3 forbids `eval`, and a build test enforces the ordering.

## License

[MIT](LICENSE)
