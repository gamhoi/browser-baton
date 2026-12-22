<div align="center">
  <img src="./assets/logo.svg" alt="Browser Baton Logo" width="84" height="84" />
  <h1>Browser Baton</h1>
  <p><strong>Hand off your real Chrome to AI agents — take it back anytime.</strong></p>
  <p>
    A lightweight, local-first MCP server &amp; Chromium MV3 extension that connects AI coding agents to your everyday browser with instant human takeover and token-efficient incremental observation.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/browser-baton"><img src="https://img.shields.io/npm/v/browser-baton?color=2563eb&logo=npm" alt="npm version" /></a>
    <a href="https://github.com/gamhoi/browser-baton/releases/latest"><img src="https://img.shields.io/github/v/release/gamhoi/browser-baton?color=0ea5e9&logo=github" alt="GitHub Release" /></a>
    <a href="https://github.com/gamhoi/browser-baton/actions/workflows/ci.yml"><img src="https://github.com/gamhoi/browser-baton/actions/workflows/ci.yml/badge.svg" alt="CI Status" /></a>
    <a href="https://chromewebstore.google.com/detail/browser-baton/nfhmnncheaifocfhifbophlhaaeggmgk"><img src="https://img.shields.io/badge/Chrome_Web_Store-Install-22c55e?logo=googlechrome&logoColor=white" alt="Install on Chrome Web Store" /></a>
    <a href="https://microsoftedge.microsoft.com/addons/detail/browser-baton/ollhkkipebihfgamlagkdabdegddcjlh"><img src="https://img.shields.io/badge/Edge_Add--ons-Install-0ea5e9?logo=microsoftedge&logoColor=white" alt="Install on Microsoft Edge Add-ons" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e" alt="MIT License" /></a>
  </p>
</div>

<p align="center">
  <img src="./assets/store/store-1-hero.jpg" alt="Browser Baton Hero — Real Chrome controlled by AI with instant Take Control overlay" width="100%" />
</p>

---

## Quick Start

**Prerequisites:** `Node.js >= 20.11` and **Chrome / Edge / Brave `>= 120`**.

### 1. Install the Browser Extension

- **Chrome / Brave**: [Install from Chrome Web Store](https://chromewebstore.google.com/detail/browser-baton/nfhmnncheaifocfhifbophlhaaeggmgk)
- **Microsoft Edge**: [Install from Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/browser-baton/ollhkkipebihfgamlagkdabdegddcjlh)
- **Manual Install**: Download `browser-baton-extension-*.zip` from [GitHub Releases](https://github.com/gamhoi/browser-baton/releases/latest), unzip it, open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, and click **Load unpacked**.

Pin the **Browser Baton** icon to see live status: **`ON`** (green, connected to the local MCP server) or **`OFF`** (gray, waiting in standby).

### 2. Add the MCP Server

**Claude Code (one-liner):**

```bash
claude mcp add browser-baton -- npx -y browser-baton@latest
```

**Cursor, Antigravity, Claude Desktop, or any MCP client (JSON config):**

```json
{
  "mcpServers": {
    "browser-baton": {
      "command": "npx",
      "args": ["-y", "browser-baton@latest"]
    }
  }
}
```

<details>
<summary><strong>Local source build, CLI flags &amp; environment variables</strong></summary>

#### macOS / Linux

```json
{
  "mcpServers": {
    "browser-baton": {
      "command": "node",
      "args": ["/absolute/path/to/browser-baton/dist/server/index.js"]
    }
  }
}
```

#### Windows

```json
{
  "mcpServers": {
    "browser-baton": {
      "command": "node",
      "args": ["C:\\path\\to\\browser-baton\\dist\\server\\index.js"]
    }
  }
}
```

#### CLI Flags &amp; Environment Variables

- `--direct` (or `BROWSER_BATON_DIRECT_STDIO=1`): run single-process stdio without the shared daemon.
- `BROWSER_BATON_PORT`: pin a specific loopback port (e.g., `9334`).
- `BROWSER_BATON_HOME`: override the daemon state directory (default `~/.browser-baton`).
- `BROWSER_BATON_IDLE_MS`: tune idle daemon shutdown timeout (default `10000` ms).

</details>

### 3. Try Your First Prompt

Once your MCP client starts, the extension badge automatically turns green (`ON`). Paste this to verify:

```text
Open https://example.com in a new tab, read the main heading, and tell me if there are any console errors.
```

---

## Why Browser Baton

| Capability | Headless Browser MCP | Remote-Debugging CDP MCP | **Browser Baton** |
| --- | --- | --- | --- |
| Reuse existing logins &amp; cookies | No (fresh profile) | Yes (requires special launch flag) | **Yes — your everyday browser** |
| Works without restarting browser | Yes | No (needs `--remote-debugging-port`) | **Yes — install extension &amp; go** |
| Instant human takeover (`Esc` / pill) | No | No | **Yes — login, 2FA, CAPTCHA handoff** |
| Multi-agent shared bridge | Separate instances | Often conflicts on one port | **Yes — one shared daemon (`9333–9335`)** |
| Package footprint | Heavy (browser binaries) | Medium–Heavy | **Lightweight (`~94 kB`, zero Playwright)** |
| Token efficiency on multi-step tasks | Full snapshots per step | Full snapshots / verbose logs | **Stable refs + auto-delta diffs + `≤1568px` JPEG** |

---

## Key Features

- **Seamless Human-in-the-Loop Control**: Every controlled tab shows a blue screen-share border, a distinct `AI` virtual cursor, and a floating capsule bar (`Take Control [Esc]` / `Give Control Back`). Pause automation anytime for login, 2FA, or manual edits — and hand control right back without losing context.
- **Token-Efficient by Design**: Consolidates browsing into **12 typed MCP tools** with a compact schema. Actions run in batches via `browser_act`, reuse same-document element refs, and automatically return compact semantic deltas (`+`/`~`/`-`) instead of dumping the full page tree after every click. Screenshots default to compressed `JPEG` (`≤1568px`).
- **Built-in Frontend Debugging**: Inspect `browser_console` logs and uncaught exceptions, query `browser_network` requests and bodies, and evaluate JS with `browser_eval`. When an action triggers a new console error or HTTP `>= 400` failure, a one-line `⚠` alert is automatically piggybacked — with zero overhead on clean steps.
- **Multi-Agent Ready**: Connect **Claude Code**, **Cursor**, and **Antigravity** simultaneously over a single shared loopback daemon (`127.0.0.1:9333–9335`). Each client works smoothly without fighting over the browser connection.

<p align="center">
  <img src="./assets/store/store-2-control-safety.jpg" alt="Human-in-the-loop takeover states, AI virtual cursor, and sensitive domain guard" width="100%" />
</p>

---

## Security &amp; Privacy

Browser automation touches sensitive sessions, so Browser Baton keeps strict, auditable boundaries:

- **Minimal Permissions, No `<all_urls>`**: The MV3 extension requests only 5 permissions (`debugger`, `tabs`, `tabGroups`, `storage`, `alarms`) and **no `<all_urls>` host permission**. It attaches strictly to tabs you allow an agent to use.
- **Loopback-Only Transport**: All traffic stays strictly on `127.0.0.1` with `Host` header validation and per-daemon token authentication. No cloud relay, no telemetry, no external servers.
- **Automatic Sensitive Data Redaction**: Visible password fields are automatically masked during screenshots, and `browser_network` redacts `Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization`, and `x-api-key` headers by default (`[redacted]`).
- **Sensitive Domain Guard**: Block agent attachment and navigation on matching domains directly from the extension Settings drawer (supports exact domains like `paypal.com`, subdomains like `accounts.google.com`, and wildcards like `*.bank`).
- **Popup Emergency Controls**: Use **`Detach All (Emergency Stop)`** in the extension popup to immediately detach every controlled tab and release the debugger. Use **`Local Bridge WebSocket URL`** in popup Settings if you pin a custom port via `BROWSER_BATON_PORT`.

See [PRIVACY.md](./PRIVACY.md) for the full privacy policy.

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients["MCP Clients (stdio)"]
    C1["Claude Code / Cursor / Antigravity"]
    TC["Thin Client (npx -y browser-baton@latest)"]
    C1 --> TC
  end

  subgraph Daemon["Shared Daemon (127.0.0.1:9333–9335)"]
    MCP["McpServer (12 Tools / Client)"]
    CORE["BrowserCoreEngine (CDP 1.3)"]
    BRIDGE["ExtensionBridge (HTTP /health & WS)"]
    MCP --> CORE --> BRIDGE
  end

  subgraph Ext["Chromium MV3 Extension"]
    BG["background.ts (Guard, Tabs, Events)"]
    OV["overlay.ts (Pill, Esc, AI Cursor)"]
    BG <--> OV
  end

  TC <-->|"WS /client?token=..."| MCP
  BRIDGE <-->|"WS /extension"| BG
```

- **Shared Daemon Lifecycle**: Auto-binds the first available port in `9333–9335`, stores runtime metadata in `~/.browser-baton/daemon.json`, auto-replaces stale builds on version/hash changes, and shuts down `10s` after the last MCP client disconnects.
- **Deep Browser Support**: Direct native CDP 1.3 engine covering Accessibility Tree observation with `query`/`scopeRef`/`mode` filtering, cross-origin OOPIF traversal, Shadow DOM / `<slot>` traversal, closed `<select>` selection without OS popups, multi-point `drag`, chunked `DataTransfer` file upload fallback, off-DOM `blob:`/`data:` download capture, and automatic safety tripwires (`siteChanged`, `documentChanged`, `obscuredBy`, `signIn`, `checkout`, `botCheck`, `userPaused`).

---

## 12 MCP Tools

<details>
<summary><strong>Expand full tool list</strong></summary>

| Tool | Purpose |
| --- | --- |
| `browser_tabs` | Inspect bridge `status`, or `list`, `create`, `activate`, `close`, or `detach` tabs |
| `browser_navigate` | Navigate to an `http`/`https` URL, or go `back`, `forward`, or `reload` |
| `browser_observe` | Inspect AXTree with stable refs (`interactive` default, `full`, `delta`, `query`, `scopeRef`, optional screenshot) |
| `browser_read` | Read page or element `text`, `html`, `value`, `checked`, or `attribute` without fetching the AXTree |
| `browser_act` | Execute 1 or more steps (`click`, `fill`, `select`, `check`, `press`, `hover`, `drag`, `scroll`, `wait`, `read`, `navigate`) with safety tripwires and auto-delta observation |
| `browser_capture` | Capture screenshot (`jpeg` `≤1568px` default or `png`, password-redacted) or export `pdf` (`landscape` supported) |
| `browser_upload` | Upload local file(s) via file input, associated trigger, or dropzone (`ref` or `x, y`) |
| `browser_download` | Click `ref` or `(x, y)` to capture `http/https`, `blob:`, or `data:` downloads to disk |
| `browser_wait_for_resume` | Wait for human takeover completion (`Give Control Back`) and return fresh observation |
| `browser_console` | Read buffered console logs and uncaught exceptions (`errorsOnly`, `filter`, `limit`, `clear`) |
| `browser_network` | List network requests (static filtered by default) or inspect details (headers redacted, optional body) |
| `browser_eval` | Evaluate a JS expression or (async) function in the page (optionally bound to `ref`, OOPIF-aware) |

</details>

---

## Troubleshooting &amp; FAQ

<details>
<summary><strong>Expand common issues</strong></summary>

**Extension badge stays `OFF` (gray)**
- Make sure an MCP client configured with `browser-baton` is actually running — the local daemon starts on demand and exits `10s` after all clients disconnect.
- Confirm the **Local Bridge WebSocket URL** in extension Settings matches your daemon port (default `ws://127.0.0.1:9333`, which automatically scans `9333–9335`).

**Port conflict with another local tool**
- Set `BROWSER_BATON_PORT=9340` in your MCP client env config, then update **Local Bridge WebSocket URL** in the extension popup Settings to `ws://127.0.0.1:9340`.

**A second browser (e.g., Edge while Chrome is connected) won't connect**
- Browser Baton uses a **single-browser exclusive lock** to prevent two browsers from fighting over the same daemon. Click **`Disconnect`** in the first browser's popup before connecting from the second one.

**Agent cannot attach to `chrome://`, `edge://`, or extension store pages**
- Chromium blocks the `debugger` API on internal browser URLs and extension web stores for security. Open any regular `http://` or `https://` tab first.

**Native Chrome popups (Passkeys, permissions, browser sign-in prompts) appear**
- Click **`Take Control`** (or press `Esc`), handle the prompt manually, and click **`Give Control Back`** so the agent can continue.

</details>

---

## Development &amp; Contributing

This repository builds **two targets** from a single codebase:
- `dist/server/` — MCP Server &amp; shared loopback daemon (published to **npm** as `browser-baton`).
- `dist/extension/` — Chromium MV3 Extension (published to **GitHub Releases**, **Chrome Web Store**, and **Microsoft Edge Add-ons**).

```bash
npm install
npm run typecheck
npm run build
npm test
```

When developing the extension locally:
1. Run `npm run build`.
2. Load `dist/extension/` unpacked in `chrome://extensions` (or `edge://extensions`).
3. After edits, re-run `npm run build` and click the reload icon on the extension card.

Found a bug or have an idea? Open an issue at [github.com/gamhoi/browser-baton/issues](https://github.com/gamhoi/browser-baton/issues).

## License

[MIT](./LICENSE)
