# Browser Baton (`browser-baton`)

Cross-platform (macOS / Windows / Linux) TypeScript browser-control engine, Chromium MV3 Extension, and MCP Server with compact Accessibility Tree refs, instant human-in-the-loop takeover, and multi-agent shared daemon support.

## Highlights

- **14 MCP Tools**: `browser_status`, `browser_tabs`, `browser_navigate`, `browser_observe`, `browser_click`, `browser_fill`, `browser_select`, `browser_press`, `browser_scroll`, `browser_wait`, `browser_capture`, `browser_upload`, `browser_wait_for_resume`, `browser_run_program`.
- **AXTree + `ElementRef` Engine**:
  - Compact accessibility snapshots with per-generation `e1`, `e2` refs, collapsed closed `<select>` summaries (`options=N (collapsed)`), `maxLines`/`offsetLines` pagination, `labelHint` attribute fallback, and hidden `0x0` iframe filtering.
  - Cross-origin OOPIF traversal (`Target.setAutoAttach`) + Shadow DOM and `<slot>` element traversal.
- **Precision Interaction & Safety**:
  - Computed-style visibility checks & `elementsFromPoint` occlusion detection with `<label>` coordinate forwarding (`forwardedPoint`) for hidden native checkboxes and radios.
  - Native `<select>` keyboard/atomic selection (`closed_select`), double-`requestAnimationFrame` RenderFence + `domStable` / `networkIdle` waits, `FedCm` + no-effect click native-dialog escalation (`userActionRequired`), and `_blank` / `documentChanged` / `siteChanged` / `botCheck` tripwires.
- **Human-in-the-Loop Takeover & Approvals**:
  - Shadow DOM takeover pill (`Take Control` / `Give Control Back`), click-on-page instant takeover, background-tab control, `browser_wait_for_resume` automatic wake-up, WebAuthn guard syncing, and `requireApproval` in-page `Approve / Deny` cards.

## Architecture

```text
AI Agent 1 (Antigravity) ──stdio──┐
AI Agent 2 (Claude Code) ──stdio──┼──▶ Thin Client (dist/server/index.js)
AI Agent 3 (Cursor)      ──stdio──┘         │ ws://127.0.0.1:<port>/client?token=...
                                            ▼
                                     Shared Daemon (dist/server/daemon.js)
                                       ├── McpServer sessions (14 tools per client)
                                       ├── BrowserCoreEngine (shared tabs & refs)
                                       └── ExtensionBridgeServer (9333–9335)
                                            ├── GET /health (zero-red-error probe)
                                            └── WS /extension (chrome-extension:// only)
                                                 ▲
                                                 │
Chromium MV3 Extension (dist/extension/) — Chrome / Edge / Brave
  ├── background.ts (probes GET /health before WS, chrome.debugger 1.3, OOPIF, ON/OFF badge)
  └── overlay.ts (Shadow DOM takeover pill, virtual cursor, Approve/Deny modal)
```

- **Zero Red-Error Auto-Connect**: The extension polls `GET /health` with backoff (`2s`–`10s`) and opens a WebSocket **only** after a healthy daemon responds, eliminating `ERR_CONNECTION_REFUSED` console errors when no MCP client is running.
- **Multi-Client Shared Daemon**: Running multiple AI apps simultaneously connects them all to a single shared daemon (auto-binding the first free port in `9333–9335`, storing state in `~/.browser-baton/daemon.json`, auto-upgrading on version or `daemon.js` build-hash changes, and exiting `10s` after the last client disconnects).

## Build & Test

```bash
npm install
npm run typecheck
npm run build
npm test
```

## 1. Load the Browser Extension (macOS / Windows / Linux)

Works in **Google Chrome**, **Microsoft Edge**, or **Brave**:

1. Download and unzip the latest `browser-baton-extension-*.zip` from [GitHub Releases](https://github.com/gamhoi/browser-baton/releases/latest) (or build from source into `<repo-root>/dist/extension`).
2. Open `chrome://extensions` (or `edge://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted extension directory (or `dist/extension`).
5. Pin the extension icon to see its connection badge:
   - **`ON` (green)**: Connected to the shared MCP daemon.
   - **`OFF` (gray / Standby)**: Silently waiting via `GET /health` — automatically connects as soon as any MCP client starts.

## 2. Configure Your MCP Client

Once published to npm, end users only need one `npx` entry without cloning the repo:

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

Or run directly from a local build (`node`):

### macOS / Linux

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

### Windows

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

> **Options**: Pass `--direct` (or `BROWSER_BATON_DIRECT_STDIO=1`) to run single-process stdio without a shared daemon, set `BROWSER_BATON_PORT` to pin a specific port (e.g. `9334`), `BROWSER_BATON_HOME` to override the state directory, or `BROWSER_BATON_IDLE_MS` to tune idle shutdown timeout. The bridge binds strictly to `127.0.0.1` and enforces loopback `Host` + token auth on `/client` and `/shutdown`.

## Privacy & Security

All browser-to-MCP communication stays strictly on `127.0.0.1` loopback with token auth and Host validation. See [PRIVACY.md](./PRIVACY.md).

## License

[MIT](./LICENSE)
