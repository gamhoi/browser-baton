# Chrome Web Store Submission Kit for Browser Baton

Ready-to-paste copy, permission justifications, visual requirements, and step-by-step submission instructions.

---

## 1. Visual Assets Needed Before Uploading

1. **Extension Package Zip** (already generated locally without `.map` files):
   - Path: `dist/browser-baton-cws.zip`
2. **Store Icon (`128x128` PNG)**:
   - Already generated at `dist/extension/icons/icon128.png` (or replace `build.mjs` PNG generator if you want custom artwork).
3. **Screenshots (Required: at least 1, up to 5)**:
   - Dimensions: **`1280x800`**, opaque 24-bit RGB JPEG (**no alpha channel**).
   - Ready to upload from `assets/store/`:
     1. `assets/store/store-1-hero.jpg` — Hero browser window with `Browser Baton` tab group, `ON` badge, blue screen-share border, `AI` virtual cursor, `Take Control [Esc]` pill, and Light Mode popup.
     2. `assets/store/store-2-control-safety.jpg` — Human takeover states (`Agent Controlling` & `Human Control`), `AI` cursor callout, and Dark Mode popup with sensitive domain guard (`paypal.com, accounts.google.com, chase.com`).
     3. `assets/store/store-3-setup-multiagent.jpg` — Two-step `npx -y browser-baton@latest` setup, multi-agent loopback bridge diagram (`Claude Code`, `Cursor`, `Antigravity`), and Light Mode Standby popup.
4. **Small Promo Tile (`440x280` JPEG, no alpha)**:
   - Ready to upload from `assets/store/store-promo-440x280.jpg`.

---

## 2. Store Listing Tab (Copy & Paste)

- **Title:** `Browser Baton`
- **Summary (132 chars max):**
  ```text
  Local MCP bridge for AI agents to control Chrome tabs via CDP, with instant human takeover and multi-agent sharing.
  ```
  *(114 characters)*
- **Detailed Description:**
  ```text
  Browser Baton connects your real Chromium browser (Chrome, Edge, or Brave) to local AI coding agents via the Model Context Protocol (MCP) — letting agents work alongside your existing tabs and logged-in sessions while keeping you in full control.

  Key Features:
  • Local-First & Private: Connects strictly over 127.0.0.1 loopback to your own local MCP server (npx -y browser-baton@latest). No cloud relay, no telemetry, no remote servers.
  • Instant Human-in-the-Loop Takeover: Every controlled tab shows a clear border and floating control pill. Click "Take Control" (or click the active window) at any moment to pause the agent and take over for login, 2FA, or manual edits, then click "Give Control Back" to resume.
  • Accurate Accessibility-Tree Control: Uses Chrome DevTools Protocol (CDP) accessibility snapshots, Shadow DOM and cross-origin iframe inspection, occlusion hit-testing, and native <select> handling without brittle guesswork.
  • Multi-Agent Shared Bridge: Run multiple MCP clients (Claude Code, Cursor, Antigravity, etc.) simultaneously without port conflicts or console error spam.
  • Emergency Stop: Open the extension popup anytime to inspect attached tabs or click "Detach All" to stop everything immediately.

  Quick Start:
  1. Install the Browser Baton extension.
  2. Add the local MCP server to your AI client:
     npx -y browser-baton@latest
  3. Watch the extension badge turn green ("ON") when your AI client connects.

  Source code & documentation (MIT License):
  https://github.com/gamhoi/browser-baton
  ```
- **Category:** `Developer Tools`
- **Language:** `English` (or `English (United States)`)
- **Official URL / Homepage:** `https://github.com/gamhoi/browser-baton`
- **Support URL:** `https://github.com/gamhoi/browser-baton/issues`
- **Privacy Policy URL:** `https://github.com/gamhoi/browser-baton/blob/main/PRIVACY.md`

---

## 3. Privacy Practices Tab (Copy & Paste)

### Single Purpose Description
```text
Bridges a local Model Context Protocol (MCP) server on 127.0.0.1 to user-authorized browser tabs via Chrome DevTools Protocol (CDP), allowing local AI agents to inspect and automate web pages with instant human takeover.
```

### Permission Justifications

1. **`debugger`**
   ```text
   Required to attach Chrome DevTools Protocol (CDP) 1.3 to tabs controlled by the user's local MCP client on 127.0.0.1. Used to read accessibility trees, compute hit-test coordinates, dispatch input events, capture user-requested screenshots, handle JS dialogs, and coordinate input locking during agent actions. Never connects to remote hosts.
   ```
2. **`tabs`**
   ```text
   Required to list open tabs for the local MCP server, open new agent tabs, activate/close tabs upon user-delegated commands, and automatically pause human takeover when the user switches to a different tab.
   ```
3. **`tabGroups`**
   ```text
   Used to organize agent-controlled tabs into a dedicated "Browser Baton" tab group in Chrome so users can visually distinguish agent-controlled tabs from their personal tabs.
   ```
4. **`storage`**
   ```text
   Used strictly via chrome.storage.local to persist the user's custom local WebSocket bridge URL (defaulting to ws://127.0.0.1:9333) and optional sensitive-domain blocklist rules that prevent agent attach/navigation on matching domains.
   ```
5. **`alarms`**
   ```text
   Used to schedule a 1-minute keepalive alarm in the Manifest V3 service worker so the extension can silently re-probe http://127.0.0.1:9333/health when a local MCP client starts after Chrome is already open.
   ```

### Host Permissions Justification
*(None requested in `manifest.json` — `host_permissions` is omitted; `fetch('http://127.0.0.1:933x/health')` works via standard CORS from the extension service worker.)*

### Remote Code
- Select: **`No, I am not using remote code`**
- *(Reason: `background.js`, `overlay.js`, and `popup.js` are all bundled locally inside the extension package at build time.)*

### Data Usage
- Check **none** of the user-data collection boxes (no developer server receives any user data).
- Check the **3 Chrome Web Store Limited Use policy certifications** at the bottom.

---

## 4. Step-by-Step Submission Workflow

1. **Register Developer Account (One-time $5 USD fee)**
   - Go to [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole).
   - Sign in with the Google account that will own the listing, accept the Developer Agreement, and pay the one-time **$5** registration fee.
   - In **Account**, enter your **Publisher Name**, **Contact Email**, and complete the email verification link Google sends you (otherwise the Submit button stays disabled).
2. **Upload the Extension Package**
   - Click **+ New Item** → **Upload** → select `dist/browser-baton-cws.zip`.
3. **Fill Store Listing**
   - Paste the Title, Summary, Detailed Description, Category (`Developer Tools`), and upload your `1280x800` opaque screenshot(s) + `128x128` icon (`dist/extension/icons/icon128.png`).
4. **Fill Privacy Practices**
   - Paste the **Privacy Policy URL**: `https://github.com/gamhoi/browser-baton/blob/main/PRIVACY.md`.
   - Paste the **Single Purpose**, each of the **5 Permission Justifications**, select **No, I am not using remote code**, and complete the **Data Usage** certifications.
5. **Save Draft & Submit for Review**
   - Review all tabs until every section shows a green checkmark, then click **Submit for review**.
   - Note: Because `debugger` is a powerful permission, Google performs manual review; first-time review typically takes a few days to 1–2 weeks. Keep the demo instructions clear in case reviewers test without installing the CLI (`npx -y browser-baton@latest`).
6. *(Optional)* **Sync to Microsoft Edge Add-ons ($0)**
   - You can also upload the exact same `dist/browser-baton-cws.zip` to [Microsoft Partner Center (Edge Add-ons)](https://partner.microsoft.com/en-us/dashboard/microsoftedge/overview) with **$0 developer fee**.
