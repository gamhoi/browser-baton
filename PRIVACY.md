# Privacy Policy for Browser Baton

**Effective Date:** December 18, 2026

Browser Baton is an open-source browser automation bridge consisting of a Chromium Manifest V3 extension and a local Model Context Protocol (MCP) server (`browser-baton`). Your privacy and local control are core to its design.

## 1. Local-Only Communication
- Browser Baton communicates **exclusively** over local loopback (`127.0.0.1`) between the Chrome extension in your browser and the local `browser-baton` MCP daemon running on your own computer.
- Browser Baton does **not** connect to, transmit data to, or store data on any remote servers operated by the project authors or third parties.
- Browser Baton contains **no analytics, no telemetry, no crash reporting, and no tracking**.

## 2. Data Handled During Active Sessions
When you connect a local AI client (such as Claude Code, Cursor, or Antigravity) to Browser Baton and allow it to interact with a browser tab:
- **Tab metadata and page state:** Tab titles/URLs, accessibility trees, DOM inspection results, and optional user-requested screenshots are sent strictly over `127.0.0.1` to the local AI client you configured. What your chosen AI client subsequently sends to its model provider is governed by your AI client's privacy policy.
- **Password protection:** Before capturing a screenshot, Browser Baton masks rendered password field text (`input[type="password"]` and `-webkit-text-security` fields), and `browser_observe` redacts password input values from accessibility snapshots.

## 3. Local Storage
- The extension uses `chrome.storage.local` solely to remember your local WebSocket bridge endpoint URL (`batonBridgeWsUrl`, defaulting to `ws://127.0.0.1:9333`).

## 4. User Control & Safeguards
- Every controlled tab displays an explicit overlay indicator with **Take Control** / **Give Control Back** buttons and supports **Approve / Deny** confirmation modals for gated clicks.
- The extension popup includes a **Detach All (Emergency Stop)** button that immediately detaches the debugger from all tabs.

## 5. Chrome Web Store Limited Use Compliance
- Browser Baton does not collect, sell, share, or transfer user data to third parties, nor does it use browser data for advertising, profiling, or creditworthiness purposes.

## 6. Contact
If you have privacy questions or issues, please open an issue at:
https://github.com/gamhoi/browser-baton/issues
