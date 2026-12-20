interface AttachedTabState {
  tabId: number;
  title: string;
  url: string;
  controlMode?: 'agent' | 'user';
}

type ConnectionStatus = 'connected' | 'standby' | 'occupied' | 'disconnected';

interface PopupState {
  connected: boolean;
  connectionStatus?: ConnectionStatus;
  wsUrl: string;
  connectedPort?: number;
  blockedDomains?: string;
  blockedRuleCount?: number;
  attachedTabs: AttachedTabState[];
}

const settingsBtn = document.getElementById('settingsBtn') as HTMLButtonElement;
const settingsDrawer = document.getElementById('settingsDrawer') as HTMLDivElement;
const statusDot = document.getElementById('statusDot') as HTMLSpanElement;
const statusText = document.getElementById('statusText') as HTMLSpanElement;
const portPill = document.getElementById('portPill') as HTMLSpanElement;
const shieldPill = document.getElementById('shieldPill') as HTMLSpanElement;
const standbyHint = document.getElementById('standbyHint') as HTMLDivElement;
const connectBtn = document.getElementById('connectBtn') as HTMLButtonElement;
const disconnectBtn = document.getElementById('disconnectBtn') as HTMLButtonElement;
const wsUrlInput = document.getElementById('wsUrl') as HTMLInputElement;
const saveBtn = document.getElementById('saveBtn') as HTMLButtonElement;
const wsSavedHint = document.getElementById('wsSavedHint') as HTMLSpanElement;
const blockedDomainsInput = document.getElementById('blockedDomains') as HTMLTextAreaElement;
const saveDomainsBtn = document.getElementById('saveDomainsBtn') as HTMLButtonElement;
const domainsSavedHint = document.getElementById('domainsSavedHint') as HTMLSpanElement;
const tabsHeading = document.getElementById('tabsHeading') as HTMLSpanElement;
const tabList = document.getElementById('tabList') as HTMLUListElement;
const emptyTabs = document.getElementById('emptyTabs') as HTMLDivElement;
const detachAllBtn = document.getElementById('detachAllBtn') as HTMLButtonElement;
const stickyFooter = document.getElementById('stickyFooter') as HTMLElement;

function formatCompactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const shortPath = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.host}${shortPath}`;
  } catch {
    return rawUrl;
  }
}

function flashSaved(el: HTMLElement): void {
  el.classList.add('visible');
  setTimeout(() => el.classList.remove('visible'), 1600);
}

async function refresh(): Promise<void> {
  const state = (await chrome.runtime.sendMessage({
    type: 'popup.getState',
  })) as PopupState;

  const status: ConnectionStatus =
    state.connectionStatus ?? (state.connected ? 'connected' : 'standby');

  statusDot.classList.toggle('connected', status === 'connected');
  statusDot.classList.toggle('occupied', status === 'occupied');
  if (status === 'connected') {
    statusText.textContent = 'Connected to MCP';
  } else if (status === 'occupied') {
    statusText.textContent = 'Occupied · Another browser active';
  } else if (status === 'disconnected') {
    statusText.textContent = 'Disconnected · Paused';
  } else {
    statusText.textContent = 'Standby · Waiting for MCP';
  }
  portPill.textContent =
    status === 'connected' && state.connectedPort
      ? `Port ${state.connectedPort}`
      : 'Auto';

  const ruleCount = state.blockedRuleCount ?? 0;
  if (ruleCount > 0) {
    shieldPill.style.display = 'inline-block';
    shieldPill.textContent = `${ruleCount} blocked`;
    shieldPill.title = 'Sensitive domain guard rules active';
  } else {
    shieldPill.style.display = 'none';
  }

  if (status === 'occupied') {
    standbyHint.textContent =
      'Another browser is currently connected to Browser Baton. Click Disconnect there first, then click Connect Now here.';
    standbyHint.style.display = 'block';
  } else if (status === 'disconnected') {
    standbyHint.textContent =
      'Bridge connection is paused. Click Connect Now to reconnect.';
    standbyHint.style.display = 'block';
  } else if (status === 'standby') {
    standbyHint.textContent =
      'Start Claude Code, Cursor, or Antigravity with browser-baton — connects automatically over 127.0.0.1.';
    standbyHint.style.display = 'block';
  } else {
    standbyHint.style.display = 'none';
  }

  connectBtn.style.display = status === 'connected' ? 'none' : 'block';
  disconnectBtn.style.display = status === 'connected' ? 'block' : 'none';
  stickyFooter.style.display = status === 'connected' ? 'block' : 'none';

  if (document.activeElement !== wsUrlInput) {
    wsUrlInput.value = state.wsUrl;
  }
  if (
    document.activeElement !== blockedDomainsInput &&
    typeof state.blockedDomains === 'string'
  ) {
    blockedDomainsInput.value = state.blockedDomains;
  }

  const tabs = state.attachedTabs ?? [];
  tabsHeading.textContent = `Controlled Tabs (${tabs.length})`;
  detachAllBtn.disabled = tabs.length === 0;

  tabList.replaceChildren();
  if (tabs.length === 0) {
    emptyTabs.style.display = 'block';
  } else {
    emptyTabs.style.display = 'none';
    for (const tab of tabs) {
      const li = document.createElement('li');
      li.className = 'tab-row';
      li.title = tab.url;

      const meta = document.createElement('div');
      meta.className = 'tab-meta';

      const title = document.createElement('div');
      title.className = 'tab-title';
      title.textContent = tab.title || formatCompactUrl(tab.url) || `Tab ${tab.tabId}`;

      const url = document.createElement('div');
      url.className = 'tab-url';
      url.textContent = formatCompactUrl(tab.url);

      meta.append(title, url);

      const tag = document.createElement('span');
      const isUser = tab.controlMode === 'user';
      tag.className = isUser ? 'tab-tag user' : 'tab-tag';
      tag.textContent = isUser ? 'You' : 'Agent';

      li.append(meta, tag);
      tabList.appendChild(li);
    }
  }
}

settingsBtn.addEventListener('click', () => {
  const nextOpen = !settingsDrawer.classList.contains('open');
  settingsDrawer.classList.toggle('open', nextOpen);
  settingsBtn.setAttribute('aria-expanded', String(nextOpen));
});

connectBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup.connect' });
  setTimeout(() => void refresh(), 250);
});

disconnectBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup.disconnect' });
  await refresh();
});

saveBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({
    type: 'popup.setWsUrl',
    wsUrl: wsUrlInput.value.trim(),
  });
  flashSaved(wsSavedHint);
  setTimeout(() => void refresh(), 400);
});

saveDomainsBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({
    type: 'popup.setBlockedDomains',
    blockedDomains: blockedDomainsInput.value,
  });
  flashSaved(domainsSavedHint);
  setTimeout(() => void refresh(), 150);
});

detachAllBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup.detachAll' });
  await refresh();
});

void refresh();
setInterval(() => void refresh(), 2000);
