import {
  matchBlockedDomain,
  parseBlockedDomainRules,
} from '../shared/domain-filter.js';
import type {
  ExtensionToServerMessage,
  HostMethod,
  OopifSessionInfo,
  OverlayPointerStep,
  ServerToExtensionMessage,
  TabInfo,
} from '../shared/protocol.js';

const DEFAULT_WS_URL = 'ws://127.0.0.1:9333';
const DEFAULT_BRIDGE_PORTS = [9333, 9334, 9335] as const;
const WS_URL_STORAGE_KEY = 'batonBridgeWsUrl';
const BLOCKED_DOMAINS_STORAGE_KEY = 'batonBlockedDomains';
const INSTANCE_ID_STORAGE_KEY = 'batonInstanceId';
const GROUP_ID_STORAGE_KEY = 'batonAgentGroupId';
const GROUP_TITLE = 'Browser Baton';
const OVERLAY_WORLD_NAME = 'baton-overlay';

type ConnectionStatus = 'connected' | 'standby' | 'occupied' | 'disconnected';

let ws: WebSocket | null = null;
let connectionStatus: ConnectionStatus = 'standby';
let instanceIdCache: string | null = null;
let connectInFlight: Promise<void> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let reconnectDelayMs = 2000;
let agentGroupId: number | null = null;
let tabGroupQueue: Promise<void> = Promise.resolve();
const attachInFlight = new Map<number, Promise<void>>();
let focusedWindowId: number = chrome.windows.WINDOW_ID_NONE;
let focusedWindowSince = 0;
const WINDOW_FOCUS_GRACE_MS = 350;

chrome.windows.getLastFocused({}, (win) => {
  if (win?.focused && win.id != null) {
    focusedWindowId = win.id;
    focusedWindowSince = Date.now() - WINDOW_FOCUS_GRACE_MS;
  }
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    focusedWindowId = chrome.windows.WINDOW_ID_NONE;
    focusedWindowSince = 0;
    return;
  }
  if (windowId !== focusedWindowId) {
    focusedWindowId = windowId;
    focusedWindowSince = Date.now();
  }
});

function updateBadge(connected: boolean): void {
  void chrome.action
    .setBadgeText({ text: connected ? 'ON' : 'OFF' })
    .catch(() => {});
  void chrome.action
    .setBadgeBackgroundColor({ color: connected ? '#16a34a' : '#64748b' })
    .catch(() => {});
}

const attachedTabs = new Set<number>();
const agentCreatedTabs = new Set<number>();
const tabControlMode = new Map<number, 'agent' | 'user'>();
const overlayScriptIds = new Map<number, string>();
const overlayContextIds = new Map<number, number>();
const inputBracketDepth = new Map<number, number>();
const inputPassingCount = new Map<number, number>();

function activateUserControl(tabId: number): void {
  tabControlMode.set(tabId, 'user');
  inputBracketDepth.delete(tabId);
  inputPassingCount.delete(tabId);
  void chrome.debugger
    .sendCommand({ tabId }, 'Input.setIgnoreInputEvents', { ignore: false })
    .catch(() => {});
  void chrome.debugger
    .sendCommand({ tabId }, 'WebAuthn.disable')
    .catch(() => {});
  void evalOverlay(
    tabId,
    `window.__batonOverlay?.setState(${JSON.stringify({
      shown: true,
      active: false,
      mode: 'user_control',
    })})`,
  );
  sendToServer({ type: 'takeover.userPaused', tabId });
}
const oopifSessionsByTab = new Map<number, Map<string, OopifSessionInfo>>();

const PASS_THROUGH_INPUT_METHODS = new Set([
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Input.dispatchTouchEvent',
]);

let overlaySourceCache: string | null = null;

async function getOverlaySource(): Promise<string> {
  if (overlaySourceCache) return overlaySourceCache;
  const resp = await fetch(chrome.runtime.getURL('overlay.js'));
  if (!resp.ok) throw new Error(`Failed to load overlay.js (${resp.status})`);
  overlaySourceCache = await resp.text();
  return overlaySourceCache;
}

async function getBridgeUrl(): Promise<string> {
  const res = await chrome.storage.local.get(WS_URL_STORAGE_KEY);
  const val = res[WS_URL_STORAGE_KEY];
  return typeof val === 'string' && val.startsWith('ws') ? val : DEFAULT_WS_URL;
}

function sendToServer(msg: ExtensionToServerMessage): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

async function getBlockedDomainsRaw(): Promise<string> {
  const res = await chrome.storage.local.get(BLOCKED_DOMAINS_STORAGE_KEY);
  const val = res[BLOCKED_DOMAINS_STORAGE_KEY];
  return typeof val === 'string' ? val : '';
}

async function assertUrlAllowed(url: string): Promise<void> {
  const raw = await getBlockedDomainsRaw();
  const rules = parseBlockedDomainRules(raw);
  const matched = matchBlockedDomain(url, rules);
  if (matched) {
    throw new Error(
      `Blocked by Browser Baton sensitive domain rule ("${matched}"). Remove it in the extension Settings if you want agent access.`,
    );
  }
}

async function listTabsInfo(): Promise<TabInfo[]> {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((t): t is chrome.tabs.Tab & { id: number; windowId: number } => t.id != null)
    .map((t) => ({
      tabId: t.id,
      windowId: t.windowId,
      url: t.url ?? '',
      title: t.title ?? '',
      active: Boolean(t.active),
      attached: attachedTabs.has(t.id),
      groupId: t.groupId && t.groupId >= 0 ? t.groupId : undefined,
    }));
}

async function loadPersistedGroupId(): Promise<number | null> {
  if (agentGroupId !== null) return agentGroupId;
  const stored = await chrome.storage.local.get(GROUP_ID_STORAGE_KEY).catch(() => ({}));
  const val = (stored as Record<string, unknown>)[GROUP_ID_STORAGE_KEY];
  if (typeof val === 'number' && val >= 0) {
    agentGroupId = val;
    return val;
  }
  return null;
}

async function persistGroupId(gid: number | null): Promise<void> {
  agentGroupId = gid;
  if (gid === null) {
    await chrome.storage.local.remove(GROUP_ID_STORAGE_KEY).catch(() => {});
  } else {
    await chrome.storage.local.set({ [GROUP_ID_STORAGE_KEY]: gid }).catch(() => {});
  }
}

async function retryEditable<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cannot be edited right now/i.test(msg) || attempt === 4) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error('Tabs cannot be edited right now');
}

function ensureAgentTabGroup(tabId: number): Promise<void> {
  const task = tabGroupQueue.then(async () => {
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
    } catch {
      // ignore
    }

    try {
      const tab = await chrome.tabs.get(tabId);
      const existingId = await loadPersistedGroupId();
      if (existingId !== null) {
        try {
          const group = await chrome.tabGroups.get(existingId);
          if (group.windowId === tab.windowId) {
            await retryEditable(() => chrome.tabs.group({ tabIds: [tabId], groupId: existingId }));
            return;
          }
        } catch {
          await persistGroupId(null);
        }
      }
      const gid = await retryEditable(() =>
        chrome.tabs.group({
          tabIds: [tabId],
          createProperties: { windowId: tab.windowId },
        }),
      );
      await persistGroupId(gid);
      await chrome.tabGroups.update(gid, { title: GROUP_TITLE, color: 'blue' }).catch(() => {});
    } catch {
      // Tab grouping might not be available in all window types
    }
  });
  tabGroupQueue = task.catch(() => {});
  return task;
}

async function injectOverlay(tabId: number): Promise<void> {
  if (!attachedTabs.has(tabId)) return;
  try {
    const source = await getOverlaySource();
    if (!overlayScriptIds.has(tabId)) {
      const added = (await chrome.debugger.sendCommand(
        { tabId },
        'Page.addScriptToEvaluateOnNewDocument',
        { source, worldName: OVERLAY_WORLD_NAME },
      )) as { identifier?: string };
      if (added?.identifier) {
        overlayScriptIds.set(tabId, added.identifier);
      }
    }

    const tree = (await chrome.debugger.sendCommand(
      { tabId },
      'Page.getFrameTree',
    )) as { frameTree?: { frame?: { id?: string } } };
    const mainFrameId = tree?.frameTree?.frame?.id;
    if (!mainFrameId) return;

    const world = (await chrome.debugger.sendCommand(
      { tabId },
      'Page.createIsolatedWorld',
      { frameId: mainFrameId, worldName: OVERLAY_WORLD_NAME },
    )) as { executionContextId?: number };

    if (world?.executionContextId !== undefined) {
      overlayContextIds.set(tabId, world.executionContextId);
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.addBinding', {
        name: '__batonOverlayEvent',
        executionContextId: world.executionContextId,
      });
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        contextId: world.executionContextId,
        expression: source,
      });
    }
  } catch {
    // Best-effort overlay injection
  }
}

async function evalOverlay(tabId: number, expression: string): Promise<void> {
  if (!attachedTabs.has(tabId)) return;
  let ctxId = overlayContextIds.get(tabId);
  if (ctxId === undefined) {
    await injectOverlay(tabId);
    ctxId = overlayContextIds.get(tabId);
  }
  if (ctxId === undefined) return;
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      contextId: ctxId,
      expression,
    });
  } catch {
    overlayContextIds.delete(tabId);
  }
}

async function attachTab(tabId: number): Promise<void> {
  if (attachedTabs.has(tabId)) return;
  const inflight = attachInFlight.get(tabId);
  if (inflight) return inflight;

  const task = (async () => {
    const currentTab = await chrome.tabs.get(tabId).catch(() => null);
    if (currentTab?.url) {
      await assertUrlAllowed(currentTab.url);
    }
    const target = { tabId };
    await chrome.debugger.attach(target, '1.3');
    attachedTabs.add(tabId);
    tabControlMode.set(tabId, 'agent');

    await chrome.debugger.sendCommand(target, 'Page.enable').catch(() => {});
    await chrome.debugger.sendCommand(target, 'Runtime.enable').catch(() => {});
    await chrome.debugger
      .sendCommand(target, 'Network.enable', {
        maxTotalBufferSize: 10_000_000,
        maxResourceBufferSize: 5_000_000,
        maxPostDataSize: 65_536,
      })
      .catch(() => {});
    await chrome.debugger
      .sendCommand(target, 'Page.setLifecycleEventsEnabled', { enabled: true })
      .catch(() => {});
    await chrome.debugger
      .sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true })
      .catch(() => {});
    await chrome.debugger
      .sendCommand(target, 'WebAuthn.enable', { enableUI: false })
      .catch(() => {});
    await chrome.debugger
      .sendCommand(target, 'FedCm.enable', { disableRejectionDelay: true })
      .catch(() => {});
    await chrome.debugger
      .sendCommand(target, 'Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      })
      .catch(() => {});

    await ensureAgentTabGroup(tabId);
    await injectOverlay(tabId);
    await evalOverlay(
      tabId,
      `window.__batonOverlay?.setState(${JSON.stringify({
        shown: true,
        active: false,
        mode: 'agent_idle',
      })})`,
    );
  })();

  attachInFlight.set(tabId, task);
  try {
    await task;
  } finally {
    attachInFlight.delete(tabId);
  }
}

async function detachTab(tabId: number): Promise<void> {
  agentCreatedTabs.delete(tabId);
  tabControlMode.delete(tabId);
  inputBracketDepth.delete(tabId);
  inputPassingCount.delete(tabId);
  overlayScriptIds.delete(tabId);
  overlayContextIds.delete(tabId);
  oopifSessionsByTab.delete(tabId);
  if (!attachedTabs.has(tabId)) return;
  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Input.setIgnoreInputEvents', {
      ignore: false,
    });
  } catch {
    // ignore
  }
  await chrome.debugger.sendCommand({ tabId }, 'WebAuthn.disable').catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, 'FedCm.disable').catch(() => {});
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // already detached
  }
}

async function detachAllTabs(): Promise<void> {
  const ids = [...attachedTabs];
  await Promise.all(ids.map((id) => detachTab(id)));
}

async function handleHostCall(
  method: HostMethod,
  params: Record<string, unknown>,
): Promise<unknown> {
  switch (method) {
    case 'tabs.list':
      return listTabsInfo();
    case 'tabs.create': {
      const url = typeof params.url === 'string' ? params.url : 'about:blank';
      await assertUrlAllowed(url);
      const active = params.active !== false;
      const created = await chrome.tabs.create({ url, active });
      if (created.id == null) throw new Error('Failed to create tab');
      agentCreatedTabs.add(created.id);
      await attachTab(created.id);
      return {
        tabId: created.id,
        windowId: created.windowId,
        url: created.url ?? url,
        title: created.title ?? '',
        active: Boolean(created.active),
        attached: attachedTabs.has(created.id),
      } satisfies TabInfo;
    }
    case 'tabs.activate': {
      const tabId = Number(params.tabId);
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab?.windowId != null) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      return { ok: true };
    }
    case 'tabs.close': {
      const tabId = Number(params.tabId);
      await detachTab(tabId);
      await chrome.tabs.remove(tabId);
      return { ok: true };
    }
    case 'tabs.attach': {
      const tabId = Number(params.tabId);
      await attachTab(tabId);
      return { ok: true };
    }
    case 'tabs.detach': {
      const tabId = Number(params.tabId);
      await detachTab(tabId);
      return { ok: true };
    }
    case 'tabs.sessions': {
      const tabId = Number(params.tabId);
      return [...(oopifSessionsByTab.get(tabId)?.values() ?? [])];
    }
    case 'input.bracketStart': {
      const tabId = Number(params.tabId);
      const next = (inputBracketDepth.get(tabId) ?? 0) + 1;
      inputBracketDepth.set(tabId, next);
      if (next === 1 && attachedTabs.has(tabId)) {
        await evalOverlay(
          tabId,
          `window.__batonOverlay?.setState(${JSON.stringify({
            shown: true,
            active: true,
            mode: 'agent_acting',
          })})`,
        );
        await chrome.debugger
          .sendCommand({ tabId }, 'Input.setIgnoreInputEvents', { ignore: true })
          .catch(() => {});
      }
      return { depth: next };
    }
    case 'input.bracketEnd': {
      const tabId = Number(params.tabId);
      const cur = inputBracketDepth.get(tabId) ?? 0;
      const next = Math.max(0, cur - 1);
      if (next === 0) {
        inputBracketDepth.delete(tabId);
        if (attachedTabs.has(tabId)) {
          await chrome.debugger
            .sendCommand({ tabId }, 'Input.setIgnoreInputEvents', { ignore: false })
            .catch(() => {});
          if (tabControlMode.get(tabId) !== 'user') {
            await evalOverlay(
              tabId,
              `window.__batonOverlay?.setState(${JSON.stringify({
                shown: true,
                active: false,
                mode: 'agent_idle',
              })})`,
            );
          }
        }
      } else {
        inputBracketDepth.set(tabId, next);
      }
      return { depth: next };
    }
    case 'overlay.state': {
      const tabId = Number(params.tabId);
      if (params.mode === 'user_control') {
        tabControlMode.set(tabId, 'user');
      } else if (params.mode === 'agent_idle' || params.mode === 'agent_acting') {
        tabControlMode.set(tabId, 'agent');
      }
      const payload = JSON.stringify({
        shown: params.shown,
        active: params.active,
        mode: params.mode,
        statusText: params.statusText,
      });
      await evalOverlay(tabId, `window.__batonOverlay?.setState(${payload})`);
      return { ok: true };
    }
    case 'overlay.requestApproval': {
      const tabId = Number(params.tabId);
      inputBracketDepth.delete(tabId);
      inputPassingCount.delete(tabId);
      await chrome.debugger
        .sendCommand({ tabId }, 'Input.setIgnoreInputEvents', { ignore: false })
        .catch(() => {});
      const payload = JSON.stringify({
        approvalId: params.approvalId,
        title: params.title,
        detail: params.detail,
      });
      await evalOverlay(tabId, `window.__batonOverlay?.requestApproval(${payload})`);
      return { ok: true };
    }
    case 'overlay.pointer': {
      const tabId = Number(params.tabId);
      const steps = (params.steps ?? []) as OverlayPointerStep[];
      await evalOverlay(
        tabId,
        `window.__batonOverlay?.pointer(${JSON.stringify(steps)})`,
      );
      return { ok: true };
    }
  }
}

async function handleServerMessage(raw: string): Promise<void> {
  let msg: ServerToExtensionMessage;
  try {
    msg = JSON.parse(raw) as ServerToExtensionMessage;
  } catch {
    return;
  }

  if (msg.type === 'ping') {
    sendToServer({ type: 'pong', ts: msg.ts });
    return;
  }

  if (msg.type === 'cdp.send') {
    const needsPassThrough =
      PASS_THROUGH_INPUT_METHODS.has(msg.method) &&
      (inputBracketDepth.get(msg.tabId) ?? 0) > 0;
    try {
      if (msg.method === 'Page.navigate' && typeof msg.params?.url === 'string') {
        await assertUrlAllowed(msg.params.url);
      }
      if (!attachedTabs.has(msg.tabId)) {
        await attachTab(msg.tabId);
      }
      if (needsPassThrough) {
        const nextPass = (inputPassingCount.get(msg.tabId) ?? 0) + 1;
        inputPassingCount.set(msg.tabId, nextPass);
        if (nextPass === 1) {
          await chrome.debugger
            .sendCommand({ tabId: msg.tabId }, 'Input.setIgnoreInputEvents', {
              ignore: false,
            })
            .catch(() => {});
        }
      }
      const target = msg.sessionId
        ? { tabId: msg.tabId, sessionId: msg.sessionId }
        : { tabId: msg.tabId };
      let result: unknown;
      try {
        result = await chrome.debugger.sendCommand(
          target,
          msg.method,
          msg.params ?? {},
        );
      } finally {
        if (needsPassThrough) {
          const curPass = inputPassingCount.get(msg.tabId) ?? 0;
          const remPass = Math.max(0, curPass - 1);
          if (remPass === 0) {
            inputPassingCount.delete(msg.tabId);
            if ((inputBracketDepth.get(msg.tabId) ?? 0) > 0 && attachedTabs.has(msg.tabId)) {
              await chrome.debugger
                .sendCommand({ tabId: msg.tabId }, 'Input.setIgnoreInputEvents', {
                  ignore: true,
                })
                .catch(() => {});
            }
          } else {
            inputPassingCount.set(msg.tabId, remPass);
          }
        }
      }
      sendToServer({ type: 'cdp.response', id: msg.id, result });
    } catch (err) {
      sendToServer({
        type: 'cdp.response',
        id: msg.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === 'host.call') {
    try {
      const result = await handleHostCall(msg.method, msg.params);
      sendToServer({ type: 'host.response', id: msg.id, result });
    } catch (err) {
      sendToServer({
        type: 'host.response',
        id: msg.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function wsUrlToHealthUrl(wsUrl: string): string | null {
  try {
    const parsed = new URL(wsUrl);
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    parsed.pathname = '/health';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

function wsUrlToExtensionWsUrl(wsUrl: string): string {
  try {
    const parsed = new URL(wsUrl);
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/extension';
    }
    return parsed.toString();
  } catch {
    return wsUrl;
  }
}

async function getInstanceId(): Promise<string> {
  if (instanceIdCache) return instanceIdCache;
  const res = await chrome.storage.local.get(INSTANCE_ID_STORAGE_KEY);
  const existing = res[INSTANCE_ID_STORAGE_KEY];
  if (typeof existing === 'string' && existing.length > 0) {
    instanceIdCache = existing;
    return existing;
  }
  const generated = crypto.randomUUID();
  instanceIdCache = generated;
  await chrome.storage.local.set({ [INSTANCE_ID_STORAGE_KEY]: generated });
  return generated;
}

type ProbeResult = 'available' | 'occupied' | 'offline';

async function probeHealth(wsUrl: string, myInstanceId: string): Promise<ProbeResult> {
  const healthUrl = wsUrlToHealthUrl(wsUrl);
  if (!healthUrl) return 'offline';
  try {
    const resp = await fetch(healthUrl, {
      signal: AbortSignal.timeout(1500),
    });
    if (!resp.ok) return 'offline';
    const data = (await resp.json()) as {
      ok?: boolean;
      service?: string;
      extensionConnected?: boolean;
      extensionInstanceId?: string | null;
    };
    if (!data?.ok || data?.service !== 'browser-baton') {
      return 'offline';
    }
    if (
      data.extensionConnected &&
      (!data.extensionInstanceId || data.extensionInstanceId !== myInstanceId)
    ) {
      return 'occupied';
    }
    return 'available';
  } catch {
    return 'offline';
  }
}

async function getCandidateBridgeUrls(): Promise<string[]> {
  const stored = await getBridgeUrl();
  try {
    const parsed = new URL(stored);
    const isDefault =
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
      (parsed.port === '' || parsed.port === '9333') &&
      (parsed.pathname === '' || parsed.pathname === '/' || parsed.pathname === '/extension');
    if (isDefault) {
      return DEFAULT_BRIDGE_PORTS.map((p) => `ws://127.0.0.1:${p}/extension`);
    }
  } catch {
    // ignore
  }
  return [wsUrlToExtensionWsUrl(stored)];
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectBridge();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(10_000, Math.round(reconnectDelayMs * 1.5));
}

async function connectBridge(options?: { manual?: boolean }): Promise<void> {
  if (ws && ws.readyState === WebSocket.OPEN) {
    connectionStatus = 'connected';
    updateBadge(true);
    return;
  }
  if (ws && ws.readyState === WebSocket.CONNECTING) {
    return;
  }
  if (
    !options?.manual &&
    (connectionStatus === 'occupied' || connectionStatus === 'disconnected')
  ) {
    return;
  }
  if (options?.manual) {
    connectionStatus = 'standby';
    reconnectDelayMs = 2000;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }
  if (connectInFlight) {
    return connectInFlight;
  }

  connectInFlight = (async () => {
    const myInstanceId = await getInstanceId();
    const candidates = await getCandidateBridgeUrls();
    let matchedUrl: string | null = null;
    let sawOccupied = false;
    for (const candidate of candidates) {
      const probe = await probeHealth(candidate, myInstanceId);
      if (probe === 'available') {
        matchedUrl = candidate;
        break;
      }
      if (probe === 'occupied') {
        sawOccupied = true;
      }
    }

    if (!matchedUrl) {
      if (sawOccupied) {
        connectionStatus = 'occupied';
        updateBadge(false);
        return;
      }
      // No running daemon found via HTTP /health -> schedule backoff without calling new WebSocket()
      // so Chrome DevTools Errors stays clean of ERR_CONNECTION_REFUSED spam.
      connectionStatus = 'standby';
      updateBadge(false);
      scheduleReconnect();
      return;
    }

    const wsWithId = new URL(matchedUrl);
    wsWithId.searchParams.set('instanceId', myInstanceId);

    try {
      ws = new WebSocket(wsWithId.toString());
    } catch {
      connectionStatus = 'standby';
      updateBadge(false);
      scheduleReconnect();
      return;
    }

    const socket = ws;

    socket.addEventListener('open', async () => {
      reconnectDelayMs = 2000;
      connectionStatus = 'connected';
      updateBadge(true);
      const tabs = await listTabsInfo();
      sendToServer({
        type: 'hello',
        extensionVersion: chrome.runtime.getManifest().version,
        tabs,
      });
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          sendToServer({ type: 'pong', ts: Date.now() });
        }
      }, 20_000);
    });

    socket.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') {
        void handleServerMessage(ev.data);
      }
    });

    socket.addEventListener('close', (ev) => {
      if (ws === socket) ws = null;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (ev.code === 4009) {
        connectionStatus = 'occupied';
        updateBadge(false);
        return;
      }
      if (connectionStatus === 'disconnected') {
        updateBadge(false);
        return;
      }
      connectionStatus = 'standby';
      updateBadge(false);
      scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      // close event will follow
    });
  })().finally(() => {
    connectInFlight = null;
  });

  return connectInFlight;
}

const DROPPED_NOISY_CDP_EVENTS = new Set([
  'Runtime.executionContextCreated',
  'Runtime.executionContextDestroyed',
  'Runtime.executionContextsCleared',
  'Network.dataReceived',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceivedExtraInfo',
]);

// Forward CDP events + handle Take Control and JS dialogs
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId == null) return;

  if (DROPPED_NOISY_CDP_EVENTS.has(method)) {
    return;
  }

  if (method === 'Runtime.consoleAPICalled') {
    const ctxId = (params as { executionContextId?: number } | undefined)?.executionContextId;
    const overlayCtxId = overlayContextIds.get(tabId);
    if (ctxId !== undefined && overlayCtxId !== undefined && ctxId === overlayCtxId) {
      return;
    }
  }

  if (method === 'Page.javascriptDialogOpening') {
    if (tabControlMode.get(tabId) !== 'user') {
      const type = (params as { type?: string } | undefined)?.type;
      const target = source.sessionId
        ? { tabId, sessionId: source.sessionId }
        : { tabId };
      const accept =
        type === 'alert' || (type === 'beforeunload' && agentCreatedTabs.has(tabId));
      void chrome.debugger
        .sendCommand(target, 'Page.handleJavaScriptDialog', {
          accept,
        })
        .catch(() => {});
    }
  }

  if (method === 'Runtime.bindingCalled') {
    const p = params as { name?: string; payload?: string } | undefined;
    if (p?.name === '__batonOverlayEvent') {
      if (p.payload && p.payload.startsWith('{')) {
        try {
          const parsed = JSON.parse(p.payload) as {
            kind?: string;
            approvalId?: string;
            approved?: boolean;
          };
          if (parsed?.kind === 'approvalDecision') {
            if (tabControlMode.get(tabId) !== 'user') {
              void evalOverlay(
                tabId,
                `window.__batonOverlay?.setState(${JSON.stringify({
                  shown: true,
                  active: false,
                  mode: 'agent_idle',
                })})`,
              );
            }
            sendToServer({
              type: 'approval.decision',
              tabId,
              approvalId: String(parsed.approvalId ?? ''),
              approved: Boolean(parsed.approved),
            });
            return;
          }
        } catch {
          // fall through
        }
      }
      if (p.payload === 'takeControl') {
        activateUserControl(tabId);
        return;
      }
      if (p.payload === 'takeControlPage') {
        void (async () => {
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          const now = Date.now();
          const isStablyFocused =
            tab?.windowId != null &&
            tab.windowId === focusedWindowId &&
            now - focusedWindowSince >= WINDOW_FOCUS_GRACE_MS;
          if (!isStablyFocused) {
            return;
          }
          activateUserControl(tabId);
        })();
        return;
      }
      if (p.payload === 'giveControlBack') {
        tabControlMode.set(tabId, 'agent');
        void chrome.debugger
          .sendCommand({ tabId }, 'WebAuthn.enable', { enableUI: false })
          .catch(() => {});
        void evalOverlay(
          tabId,
          `window.__batonOverlay?.setState(${JSON.stringify({
            shown: true,
            active: false,
            mode: 'agent_idle',
          })})`,
        );
        sendToServer({ type: 'takeover.userResumed', tabId, reason: 'button' });
        return;
      }
    }
  }

  if (method === 'Target.attachedToTarget') {
    const p = params as {
      sessionId?: string;
      targetInfo?: { targetId?: string; type?: string; url?: string };
    } | undefined;
    if (p?.sessionId && p.targetInfo?.type === 'iframe') {
      let map = oopifSessionsByTab.get(tabId);
      if (!map) {
        map = new Map();
        oopifSessionsByTab.set(tabId, map);
      }
      map.set(p.sessionId, {
        sessionId: p.sessionId,
        targetId: p.targetInfo.targetId ?? p.sessionId,
        url: p.targetInfo.url ?? '',
      });
      const childTarget = { tabId, sessionId: p.sessionId };
      void chrome.debugger.sendCommand(childTarget, 'Page.enable').catch(() => {});
      void chrome.debugger.sendCommand(childTarget, 'Runtime.enable').catch(() => {});
      void chrome.debugger
        .sendCommand(childTarget, 'Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        })
        .catch(() => {});
    }
  }

  if (method === 'Target.detachedFromTarget') {
    const p = params as { sessionId?: string } | undefined;
    if (p?.sessionId) {
      oopifSessionsByTab.get(tabId)?.delete(p.sessionId);
    }
  }

  if (method === 'Page.frameNavigated' && !source.sessionId) {
    const frame = (params as { frame?: { parentId?: string } } | undefined)?.frame;
    if (frame && !frame.parentId) {
      overlayContextIds.delete(tabId);
      void (async () => {
        await injectOverlay(tabId);
        const mode = tabControlMode.get(tabId) === 'user' ? 'user_control' : 'agent_idle';
        await evalOverlay(
          tabId,
          `window.__batonOverlay?.setState(${JSON.stringify({
            shown: true,
            active: false,
            mode,
          })})`,
        );
      })();
    }
  }

  sendToServer({
    type: 'cdp.event',
    tabId,
    method,
    params: params as Record<string, unknown> | undefined,
    sessionId: source.sessionId,
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (tabId == null) return;
  attachedTabs.delete(tabId);
  agentCreatedTabs.delete(tabId);
  tabControlMode.delete(tabId);
  inputBracketDepth.delete(tabId);
  inputPassingCount.delete(tabId);
  overlayScriptIds.delete(tabId);
  overlayContextIds.delete(tabId);
  oopifSessionsByTab.delete(tabId);
  sendToServer({ type: 'tab.detached', tabId, reason });
});

chrome.tabs.onActivated.addListener(({ tabId: activeTabId, windowId: activeWindowId }) => {
  void (async () => {
    for (const tabId of attachedTabs) {
      if (tabId === activeTabId || tabControlMode.get(tabId) !== 'user') continue;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.windowId !== activeWindowId) continue;
      tabControlMode.set(tabId, 'agent');
      void chrome.debugger
        .sendCommand({ tabId }, 'WebAuthn.enable', { enableUI: false })
        .catch(() => {});
      void evalOverlay(
        tabId,
        `window.__batonOverlay?.setState(${JSON.stringify({
          shown: true,
          active: false,
          mode: 'agent_idle',
        })})`,
      );
      sendToServer({ type: 'takeover.userResumed', tabId, reason: 'tab_switched' });
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  agentCreatedTabs.delete(tabId);
  tabControlMode.delete(tabId);
  inputBracketDepth.delete(tabId);
  inputPassingCount.delete(tabId);
  overlayScriptIds.delete(tabId);
  overlayContextIds.delete(tabId);
  oopifSessionsByTab.delete(tabId);
});

// Popup messaging
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'popup.getState') {
    void (async () => {
      const [wsUrl, blockedDomains, tabs] = await Promise.all([
        getBridgeUrl(),
        getBlockedDomainsRaw(),
        listTabsInfo(),
      ]);
      const connected = Boolean(ws && ws.readyState === WebSocket.OPEN);
      if (connected) {
        connectionStatus = 'connected';
      }
      let connectedPort: number | undefined;
      if (connected && ws?.url) {
        try {
          const parsed = new URL(ws.url);
          const portNum = Number(parsed.port);
          if (Number.isFinite(portNum) && portNum > 0) connectedPort = portNum;
        } catch {
          // ignore
        }
      }
      const blockedRuleCount = parseBlockedDomainRules(blockedDomains).length;
      updateBadge(connected);
      sendResponse({
        connected,
        connectionStatus,
        wsUrl,
        connectedPort,
        blockedDomains,
        blockedRuleCount,
        attachedTabs: tabs
          .filter((t) => t.attached)
          .map((t) => ({
            ...t,
            controlMode: tabControlMode.get(t.tabId) ?? 'agent',
          })),
      });
    })();
    return true;
  }
  if (msg?.type === 'popup.setBlockedDomains') {
    void (async () => {
      const raw = typeof msg.blockedDomains === 'string' ? msg.blockedDomains : '';
      await chrome.storage.local.set({ [BLOCKED_DOMAINS_STORAGE_KEY]: raw });
      const rules = parseBlockedDomainRules(raw);
      for (const tabId of [...attachedTabs]) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab?.url && matchBlockedDomain(tab.url, rules)) {
          await detachTab(tabId);
        }
      }
      sendResponse({ ok: true, count: rules.length });
    })();
    return true;
  }
  if (msg?.type === 'popup.connect') {
    void (async () => {
      await connectBridge({ manual: true });
      sendResponse({ ok: true, connectionStatus });
    })();
    return true;
  }
  if (msg?.type === 'popup.disconnect') {
    void (async () => {
      connectionStatus = 'disconnected';
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      await detachAllTabs();
      if (ws) {
        const socket = ws;
        ws = null;
        try {
          socket.close(1000, 'User disconnected');
        } catch {
          // ignore
        }
      }
      updateBadge(false);
      sendResponse({ ok: true, connectionStatus });
    })();
    return true;
  }
  if (msg?.type === 'popup.setWsUrl') {
    void (async () => {
      await chrome.storage.local.set({ [WS_URL_STORAGE_KEY]: msg.wsUrl });
      if (ws) ws.close();
      await connectBridge({ manual: true });
      sendResponse({ ok: true, connectionStatus });
    })();
    return true;
  }
  if (msg?.type === 'popup.detachAll') {
    void (async () => {
      await detachAllTabs();
      sendResponse({ ok: true });
    })();
    return true;
  }
  return false;
});

// Keepalive alarm
chrome.alarms.get('baton-keepalive').then((alarm) => {
  if (!alarm) chrome.alarms.create('baton-keepalive', { periodInMinutes: 1 });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'baton-keepalive') {
    if (!ws && !reconnectTimer && connectionStatus === 'standby') {
      void connectBridge();
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  updateBadge(Boolean(ws && ws.readyState === WebSocket.OPEN));
  void connectBridge();
});
chrome.runtime.onStartup.addListener(() => {
  updateBadge(Boolean(ws && ws.readyState === WebSocket.OPEN));
  void connectBridge();
});

updateBadge(false);
void connectBridge();
