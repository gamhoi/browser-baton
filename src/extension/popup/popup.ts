interface PopupState {
  connected: boolean;
  dormant?: boolean;
  wsUrl: string;
  attachedTabs: Array<{ tabId: number; title: string; url: string }>;
}

const statusBadge = document.getElementById('statusBadge') as HTMLSpanElement;
const connectBtn = document.getElementById('connectBtn') as HTMLButtonElement;
const wsUrlInput = document.getElementById('wsUrl') as HTMLInputElement;
const saveBtn = document.getElementById('saveBtn') as HTMLButtonElement;
const tabList = document.getElementById('tabList') as HTMLUListElement;
const emptyTabs = document.getElementById('emptyTabs') as HTMLDivElement;
const detachAllBtn = document.getElementById('detachAllBtn') as HTMLButtonElement;

async function refresh(): Promise<void> {
  const state = (await chrome.runtime.sendMessage({
    type: 'popup.getState',
  })) as PopupState;

  statusBadge.textContent = state.connected ? 'Connected' : 'Waiting for MCP';
  statusBadge.classList.toggle('connected', state.connected);
  statusBadge.classList.toggle('standby', !state.connected);
  connectBtn.style.display = state.connected ? 'none' : 'block';
  if (document.activeElement !== wsUrlInput) {
    wsUrlInput.value = state.wsUrl;
  }

  tabList.innerHTML = '';
  if (state.attachedTabs.length === 0) {
    emptyTabs.style.display = 'block';
  } else {
    emptyTabs.style.display = 'none';
    for (const tab of state.attachedTabs) {
      const li = document.createElement('li');
      li.textContent = `[${tab.tabId}] ${tab.title || tab.url}`;
      li.title = tab.url;
      tabList.appendChild(li);
    }
  }
}

connectBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup.connect' });
  setTimeout(refresh, 350);
});

saveBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({
    type: 'popup.setWsUrl',
    wsUrl: wsUrlInput.value.trim(),
  });
  setTimeout(refresh, 400);
});

detachAllBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup.detachAll' });
  await refresh();
});

void refresh();
setInterval(() => void refresh(), 2000);
