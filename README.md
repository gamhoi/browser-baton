<div align="center">
  <img src="./assets/logo.svg" alt="Browser Baton Logo" width="84" height="84" />
  <h1>Browser Baton</h1>
  <p><strong>Hand off your real Chrome to AI agents — take it back anytime.</strong></p>
  <p>
    Cross-platform (macOS / Windows / Linux) MCP Server &amp; Chromium MV3 Extension with compact Accessibility Tree refs, instant human-in-the-loop takeover, sensitive-domain guard, and multi-agent shared daemon support.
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

## Highlights

- **Local-First & Private**: Strictly binds to `127.0.0.1` loopback with `Host` validation and token auth. No cloud relay, no telemetry, no remote servers.
- **Instant Human-in-the-Loop Takeover**: Every controlled tab displays a blue screen-share border, a distinct `AI` virtual cursor, and a floating capsule bar (`Take Control [Esc]` / `Give Control Back`). Click the page or press `Esc` anytime to pause automation for login, 2FA, or manual edits.
- **Sensitive Domain Guard**: Block agent attachment and navigation on matching domains (e.g., `paypal.com, accounts.google.com, chase.com`) directly from the extension Settings drawer.
- **Trusted Types & Modern Web Ready**: Pure DOM/SVG overlay rendering works cleanly even on strict Trusted Types CSP sites (`google.com`, Gmail, YouTube, Docs).
- **AXTree + Stable-Ref Auto-Delta Engine**: Same-document stable `e1`, `e2` refs across snapshots, compact `interactive` default mode with `query` and `scopeRef` filtering, automatic semantic delta diffs after actions (`+`/`~`/`-`), collapsed closed `<select>` summaries (`options=N (collapsed)`), pagination (`maxLines` / `offsetLines`), cross-origin OOPIF traversal (`Target.setAutoAttach`), and Shadow DOM / `<slot>` traversal.
- **Unified Batch Actions & Built-in Debugging**: Execute single actions or multi-step workflows in `browser_act` with safety tripwires (`documentChanged` / `siteChanged` / `botCheck` / `obscuredBy` / `userPaused`), zero-token-when-clean passive error piggybacking, and native `browser_console`, `browser_network` (with header redaction), and `browser_eval` tools.
- **Adaptive Screenshot & PDF Capture**: Defaults to compressed `jpeg` (`≤1568px` longest side) with automatic visible password redaction; supports `png` and `pdf` (including `landscape` export) with optional `outputPath`.
- **Multi-Agent Shared Bridge**: Run **Claude Code**, **Cursor**, and **Antigravity** simultaneously over a single shared daemon (`9333–9336`), with zero console error spam while in Standby.

<p align="center">
  <img src="./assets/store/store-2-control-safety.jpg" alt="Human-in-the-loop takeover states, AI virtual cursor, and sensitive domain guard" width="100%" />
</p>

---

## Architecture

```mermaid
flowchart TB
  subgraph Clients["MCP Clients (stdio)"]
    C1["Claude Code"]
    C2["Cursor"]
    C3["Antigravity"]
    TC["Thin Client (npx -y browser-baton@latest)"]
    C1 --> TC
    C2 --> TC
    C3 --> TC
  end

  subgraph Daemon["Shared Local Daemon (127.0.0.1:9333-9336)"]
    MCP["McpServer Sessions (12 Tools per Client)"]
    CORE["BrowserCoreEngine (AXTree, Refs, Hit-Test)"]
    BRIDGE["ExtensionBridgeServer (GET /health & WS /extension)"]
    MCP --> CORE
    CORE --> BRIDGE
  end

  subgraph Ext["Chromium MV3 Extension (Chrome / Edge / Brave)"]
    BG["background.ts (CDP 1.3, OOPIF, Domain Guard)"]
    OV["overlay.ts (Shadow DOM Pill, Esc Hotkey, AI Cursor)"]
    BG <--> OV
  end

  TC <-->|"ws://127.0.0.1:port/client?token=..."| MCP
  BRIDGE <-->|"chrome-extension:// only"| BG
```

- **Zero Red-Error Auto-Connect**: The extension probes `GET /health` with backoff (`2s`–`10s`) and opens a WebSocket **only** after a healthy daemon responds, eliminating `ERR_CONNECTION_REFUSED` console errors when no MCP client is running.
- **Multi-Client Shared Daemon**: Running multiple AI apps simultaneously connects them all to one shared daemon (auto-binding the first free port in `9333–9335`, persisting state in `~/.browser-baton/daemon.json`, auto-upgrading on version or `daemon.js` build-hash changes, and exiting `10s` after the last client disconnects).

---

## Quick Start

### 1. Install the Browser Extension

Works in **Google Chrome**, **Microsoft Edge**, or **Brave**:

- **Chrome Web Store**: [Install Browser Baton for Chrome / Brave](https://chromewebstore.google.com/detail/browser-baton/nfhmnncheaifocfhifbophlhaaeggmgk)
- **Microsoft Edge Add-ons**: [Install Browser Baton for Edge](https://microsoftedge.microsoft.com/addons/detail/browser-baton/ollhkkipebihfgamlagkdabdegddcjlh)
- **Manual Install (GitHub Releases)**:
  1. Download and unzip the latest `browser-baton-extension-*.zip` from [GitHub Releases](https://github.com/gamhoi/browser-baton/releases/latest).
  2. Open `chrome://extensions` (or `edge://extensions`).
  3. Enable **Developer mode**.
  4. Click **Load unpacked** and select the extracted folder (or `dist/extension` if built from source).
  5. Pin the **Browser Baton** icon to monitor status:
     - **`ON` (green)**: Connected to the shared local MCP daemon.
     - **`OFF` (gray / Standby)**: Quietly polling `GET /health` — automatically connects when any MCP client starts.

### 2. Configure Your MCP Client

Add this single `npx` entry to **Claude Code**, **Cursor**, or **Antigravity** (no repo clone required):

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
<summary><strong>Run from a local build (macOS / Linux / Windows) &amp; env options</strong></summary>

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

---

## 12 MCP Tools

<details>
<summary><strong>Expand full tool list</strong></summary>

| Tool | Purpose |
| --- | --- |
| `browser_tabs` | Inspect bridge `status`, or `list`, `create`, `activate`, `close`, or `detach` Chrome tabs |
| `browser_navigate` | Navigate to an `http`/`https` URL, or go `back`, `forward`, or `reload` |
| `browser_observe` | Inspect AXTree with stable refs (`interactive` default, `full`, `delta`, `query`, `scopeRef`, optional screenshot) |
| `browser_read` | Read page or element `text`, `html`, `value`, `checked`, or `attribute` without AXTree |
| `browser_act` | Execute 1 or more steps (`click`, `fill`, `select`, `check`, `press`, `hover`, `drag`, `scroll`, `wait`, `read`, `navigate`) with safety tripwires and auto-delta observation |
| `browser_capture` | Capture screenshot (`jpeg` `≤1568px` default or `png`, password-redacted) or export `pdf` (`landscape` supported) |
| `browser_upload` | Upload local file(s) via file input, associated trigger, or dropzone (`ref` or `x, y`) |
| `browser_download` | Click `ref` or `(x, y)` to capture `http/https`, `blob:`, or `data:` downloads to disk |
| `browser_wait_for_resume` | Wait for human takeover completion (`Give Control Back`) and return fresh observation |
| `browser_console` | Read buffered console logs and uncaught exceptions (`errorsOnly`, `filter`, `clear`) |
| `browser_network` | List network requests (static filtered by default) or inspect request/response details (headers redacted, optional body) |
| `browser_eval` | Evaluate a JS expression or (async) function in the page (optionally bound to `ref`, OOPIF-aware) |

</details>

---

## Development

The repository builds **two targets** from a single codebase:
- `dist/server/` — MCP Server &amp; shared loopback daemon (published to npm as `browser-baton`).
- `dist/extension/` — Chromium MV3 Extension (packaged as `browser-baton-extension-v*.zip` on GitHub Releases &amp; Chrome Web Store).

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Privacy &amp; Security

All browser-to-MCP communication stays strictly on `127.0.0.1` loopback with token auth and `Host` validation. See [PRIVACY.md](./PRIVACY.md).

## License

[MIT](./LICENSE)
