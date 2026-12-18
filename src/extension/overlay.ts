import type { OverlayMode, OverlayPointerStep } from '../shared/protocol.js';

declare global {
  interface Window {
    __batonOverlay?: {
      setState(state: {
        shown?: boolean;
        active?: boolean;
        mode?: OverlayMode;
        statusText?: string;
      }): void;
      pointer(steps: OverlayPointerStep[]): void;
      requestApproval(req: {
        approvalId: string;
        title: string;
        detail?: string;
      }): void;
      clearApproval(): void;
    };
    __batonOverlayEvent?: (payload: string) => void;
  }
}

(function initBatonOverlay() {
  if (window.__batonOverlay) return;

  const HOST_ID = '__baton_takeover_host__';

  interface MountedUi {
    host: HTMLElement;
    shadow: ShadowRoot;
    shield: HTMLElement;
    cursor: HTMLElement;
    pill: HTMLElement;
    statusLabel: HTMLElement;
    btn: HTMLButtonElement;
    border: HTMLElement;
    approvalCard: HTMLElement;
    approvalTitle: HTMLElement;
    approvalDetail: HTMLElement;
    approveBtn: HTMLButtonElement;
    denyBtn: HTMLButtonElement;
    activeApprovalId: string | null;
    mode: OverlayMode;
  }

  let mounted: MountedUi | null = null;

  function applyModeToUi(ui: MountedUi, mode: OverlayMode, statusText?: string): void {
    ui.mode = mode;
    ui.host.dataset.mode = mode;
    ui.border.dataset.mode = mode;
    ui.pill.dataset.mode = mode;
    ui.shield.dataset.mode = mode;

    if (mode === 'user_control') {
      ui.btn.textContent = 'Give Control Back';
      ui.btn.dataset.kind = 'resume';
      ui.cursor.dataset.shown = 'false';
      ui.statusLabel.textContent = statusText || 'You are in control';
    } else if (mode === 'approval_required') {
      ui.btn.textContent = 'Take Control';
      ui.btn.dataset.kind = 'take';
      ui.statusLabel.textContent = statusText || 'Approval required';
    } else if (mode === 'agent_acting') {
      ui.btn.textContent = 'Take Control';
      ui.btn.dataset.kind = 'take';
      ui.statusLabel.textContent = statusText || 'Baton acting…';
    } else {
      ui.btn.textContent = 'Take Control';
      ui.btn.dataset.kind = 'take';
      ui.statusLabel.textContent =
        statusText || 'Baton controlling · click page to take over';
    }
  }

  function ensureMounted(): MountedUi | null {
    if (!document.documentElement) return null;
    if (mounted && mounted.host.isConnected) {
      return mounted;
    }

    for (const stale of document.querySelectorAll(`#${HOST_ID}`)) {
      stale.remove();
    }

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;pointer-events:none;display:none;';
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      .baton-shield {
        position: fixed;
        inset: 0;
        pointer-events: none;
        background: transparent;
        z-index: 1;
      }
      .baton-shield[data-mode="agent_idle"] {
        pointer-events: auto;
        cursor: pointer;
      }
      .baton-border {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2;
        box-sizing: border-box;
        border: 3px solid rgba(59, 130, 246, 0.55);
        box-shadow: inset 0 0 24px rgba(59, 130, 246, 0.22);
        transition: border-color 180ms ease, box-shadow 180ms ease;
      }
      .baton-border[data-active="true"] {
        border-color: rgba(37, 99, 235, 0.9);
        box-shadow: inset 0 0 36px rgba(37, 99, 235, 0.35);
      }
      .baton-border[data-mode="user_control"] {
        border-color: rgba(245, 158, 11, 0.72);
        box-shadow: inset 0 0 24px rgba(245, 158, 11, 0.22);
      }
      .baton-border[data-mode="approval_required"] {
        border-color: rgba(168, 85, 247, 0.85);
        box-shadow: inset 0 0 28px rgba(168, 85, 247, 0.28);
      }
      .baton-approval-card {
        position: fixed;
        left: 50%;
        bottom: 72px;
        z-index: 5;
        transform: translateX(-50%);
        pointer-events: auto;
        display: none;
        flex-direction: column;
        gap: 8px;
        min-width: 280px;
        max-width: 420px;
        padding: 14px 16px;
        border-radius: 14px;
        background: rgba(15, 23, 42, 0.96);
        color: #f8fafc;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
        border: 1px solid rgba(168, 85, 247, 0.55);
        backdrop-filter: blur(10px);
      }
      .baton-approval-card[data-shown="true"] {
        display: flex;
      }
      .baton-approval-title {
        font-size: 13px;
        font-weight: 600;
        color: #f8fafc;
      }
      .baton-approval-detail {
        font-size: 12px;
        color: #cbd5e1;
        word-break: break-word;
      }
      .baton-approval-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 4px;
      }
      .baton-approval-btn {
        appearance: none;
        border: none;
        border-radius: 999px;
        padding: 6px 14px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        color: #ffffff;
      }
      .baton-approval-btn[data-choice="approve"] {
        background: #16a34a;
      }
      .baton-approval-btn[data-choice="approve"]:hover {
        background: #15803d;
      }
      .baton-approval-btn[data-choice="deny"] {
        background: #ef4444;
      }
      .baton-approval-btn[data-choice="deny"]:hover {
        background: #dc2626;
      }
      .baton-cursor {
        position: fixed;
        left: 0;
        top: 0;
        width: 24px;
        height: 24px;
        z-index: 3;
        pointer-events: none;
        transform: translate3d(-100px, -100px, 0);
        transition: transform 45ms linear;
        opacity: 0;
        filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.35));
      }
      .baton-cursor[data-shown="true"] {
        opacity: 1;
      }
      .baton-cursor[data-pressed="true"] svg {
        transform: scale(0.86);
      }
      .baton-pill {
        position: fixed;
        left: 50%;
        bottom: 18px;
        z-index: 4;
        transform: translateX(-50%);
        pointer-events: auto;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 14px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.92);
        color: #f8fafc;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 13px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
        border: 1px solid rgba(148, 163, 184, 0.25);
        backdrop-filter: blur(8px);
      }
      .baton-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #38bdf8;
      }
      .baton-pill[data-active="true"] .baton-dot {
        background: #22c55e;
        box-shadow: 0 0 8px #22c55e;
      }
      .baton-pill[data-mode="user_control"] .baton-dot {
        background: #f59e0b;
        box-shadow: 0 0 8px #f59e0b;
      }
      .baton-pill[data-mode="approval_required"] .baton-dot {
        background: #a855f7;
        box-shadow: 0 0 8px #a855f7;
      }
      .baton-btn {
        appearance: none;
        border: none;
        border-radius: 999px;
        padding: 5px 12px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        background: #ef4444;
        color: #ffffff;
      }
      .baton-btn:hover {
        background: #dc2626;
      }
      .baton-btn[data-kind="resume"] {
        background: #16a34a;
      }
      .baton-btn[data-kind="resume"]:hover {
        background: #15803d;
      }
    `;

    const shield = document.createElement('div');
    shield.className = 'baton-shield';

    const border = document.createElement('div');
    border.className = 'baton-border';

    const cursor = document.createElement('div');
    cursor.className = 'baton-cursor';
    cursor.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none">
      <path d="M4 3L19 11L12 13L9 20L4 3Z" fill="#2563EB" stroke="#FFFFFF" stroke-width="1.8" stroke-linejoin="round"/>
    </svg>`;

    const pill = document.createElement('div');
    pill.className = 'baton-pill';
    const dot = document.createElement('span');
    dot.className = 'baton-dot';
    const statusLabel = document.createElement('span');
    statusLabel.className = 'baton-status';
    const btn = document.createElement('button');
    btn.className = 'baton-btn';
    btn.type = 'button';

    const approvalCard = document.createElement('div');
    approvalCard.className = 'baton-approval-card';
    const approvalTitle = document.createElement('div');
    approvalTitle.className = 'baton-approval-title';
    const approvalDetail = document.createElement('div');
    approvalDetail.className = 'baton-approval-detail';
    const approvalActions = document.createElement('div');
    approvalActions.className = 'baton-approval-actions';
    const denyBtn = document.createElement('button');
    denyBtn.className = 'baton-approval-btn';
    denyBtn.type = 'button';
    denyBtn.dataset.choice = 'deny';
    denyBtn.textContent = 'Deny';
    const approveBtn = document.createElement('button');
    approveBtn.className = 'baton-approval-btn';
    approveBtn.type = 'button';
    approveBtn.dataset.choice = 'approve';
    approveBtn.textContent = 'Approve';
    approvalActions.append(denyBtn, approveBtn);
    approvalCard.append(approvalTitle, approvalDetail, approvalActions);

    pill.append(dot, statusLabel, btn);
    shadow.append(style, shield, border, cursor, approvalCard, pill);
    document.documentElement.appendChild(host);

    const ui: MountedUi = {
      host,
      shadow,
      shield,
      cursor,
      pill,
      statusLabel,
      btn,
      border,
      approvalCard,
      approvalTitle,
      approvalDetail,
      approveBtn,
      denyBtn,
      activeApprovalId: null,
      mode: 'agent_idle',
    };
    applyModeToUi(ui, 'agent_idle');

    // Prevent accidental scroll while Agent owns the visible page
    const blockScroll = (e: Event) => {
      if (ui.mode === 'agent_idle') {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    shield.addEventListener('wheel', blockScroll, { passive: false });
    shield.addEventListener('touchmove', blockScroll, { passive: false });

    // Absorb mouse-down without prematurely seizing control so bringing a
    // background Chrome window to the foreground does not trigger takeover.
    shield.addEventListener('pointerdown', (e) => {
      if (ui.mode !== 'agent_idle') return;
      e.preventDefault();
      e.stopPropagation();
    });

    // Only left-button clicks on an already-focused window hand control to user.
    shield.addEventListener('click', (e) => {
      if (ui.mode !== 'agent_idle') return;
      if (!e.isTrusted || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      window.__batonOverlayEvent?.('takeControlPage');
    });

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (ui.mode === 'user_control') {
        applyModeToUi(ui, 'agent_idle');
        window.__batonOverlayEvent?.('giveControlBack');
      } else {
        applyModeToUi(ui, 'user_control');
        window.__batonOverlayEvent?.('takeControl');
      }
    });

    const sendApproval = (approved: boolean, e: Event) => {
      e.stopPropagation();
      e.preventDefault();
      const approvalId = ui.activeApprovalId;
      ui.activeApprovalId = null;
      ui.approvalCard.dataset.shown = 'false';
      applyModeToUi(ui, 'agent_idle');
      if (approvalId) {
        window.__batonOverlayEvent?.(
          JSON.stringify({ kind: 'approvalDecision', approvalId, approved }),
        );
      }
    };
    approveBtn.addEventListener('click', (e) => sendApproval(true, e));
    denyBtn.addEventListener('click', (e) => sendApproval(false, e));

    mounted = ui;
    return mounted;
  }

  let pointerQueue: Promise<void> = Promise.resolve();

  window.__batonOverlay = {
    setState(state) {
      const ui = ensureMounted();
      if (!ui) return;
      if (state.shown !== undefined) {
        ui.host.style.display = state.shown ? 'block' : 'none';
      }
      if (state.active !== undefined) {
        ui.border.dataset.active = String(state.active);
        ui.pill.dataset.active = String(state.active);
      }
      if (state.mode !== undefined) {
        applyModeToUi(ui, state.mode, state.statusText);
      } else if (state.statusText) {
        ui.statusLabel.textContent = state.statusText;
      }
    },
    pointer(steps) {
      const ui = ensureMounted();
      if (!ui) return;
      ui.host.style.display = 'block';
      ui.cursor.dataset.shown = 'true';

      pointerQueue = pointerQueue.then(async () => {
        for (const step of steps) {
          ui.cursor.style.transform = `translate3d(${Math.round(step.x)}px, ${Math.round(step.y)}px, 0)`;
          if (step.kind === 'down') {
            ui.cursor.dataset.pressed = 'true';
          } else if (step.kind === 'up') {
            ui.cursor.dataset.pressed = 'false';
          }
          await new Promise((r) => setTimeout(r, step.kind === 'move' ? 8 : 30));
        }
      });
    },
    requestApproval(req) {
      const ui = ensureMounted();
      if (!ui) return;
      ui.host.style.display = 'block';
      ui.activeApprovalId = req.approvalId;
      ui.approvalTitle.textContent = req.title || 'Approve agent action?';
      ui.approvalDetail.textContent = req.detail || '';
      ui.approvalDetail.style.display = req.detail ? 'block' : 'none';
      ui.approvalCard.dataset.shown = 'true';
      applyModeToUi(ui, 'approval_required', req.title || 'Approval required');
    },
    clearApproval() {
      const ui = ensureMounted();
      if (!ui) return;
      ui.activeApprovalId = null;
      ui.approvalCard.dataset.shown = 'false';
    },
  };
})();
