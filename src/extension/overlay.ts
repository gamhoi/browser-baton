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
  if (window.top !== window) return;
  if (window.__batonOverlay) return;

  const HOST_ID = '__baton_takeover_host__';

  interface MountedUi {
    host: HTMLElement;
    shadow: ShadowRoot;
    shield: HTMLElement;
    cursor: HTMLElement;
    pill: HTMLElement;
    logoIcon: HTMLElement;
    dot: HTMLElement;
    statusLabel: HTMLElement;
    btn: HTMLButtonElement;
    btnText: HTMLElement;
    btnKbd: HTMLElement;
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
  let listenersInstalled = false;
  let pointerGen = 0;
  let cursorIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastToggleRepromoteAt = 0;
  let modalObserver: MutationObserver | null = null;

  function stopCursorAnimation(ui?: MountedUi): void {
    pointerGen += 1;
    if (cursorIdleTimer !== null) {
      clearTimeout(cursorIdleTimer);
      cursorIdleTimer = null;
    }
    if (ui) {
      ui.cursor.dataset.shown = 'false';
      ui.cursor.dataset.pressed = 'false';
    }
  }

  function applyModeToUi(ui: MountedUi, mode: OverlayMode, statusText?: string): void {
    const prevMode = ui.mode;
    ui.mode = mode;
    ui.host.dataset.mode = mode;
    ui.border.dataset.mode = mode;
    ui.pill.dataset.mode = mode;
    ui.shield.dataset.mode = mode;

    if (mode === 'user_control') {
      stopCursorAnimation(ui);
      ui.activeApprovalId = null;
      ui.approvalCard.dataset.shown = 'false';
      ui.logoIcon.style.display = 'none';
      ui.dot.style.display = 'inline-block';
      ui.btnText.textContent = 'Give Control Back';
      ui.btnKbd.style.display = 'none';
      ui.btn.dataset.kind = 'resume';
      ui.statusLabel.textContent = statusText || 'You are in control';
    } else if (mode === 'approval_required') {
      ui.logoIcon.style.display = 'none';
      ui.dot.style.display = 'inline-block';
      ui.btnText.textContent = 'Take Control';
      ui.btnKbd.style.display = 'inline-block';
      ui.btn.dataset.kind = 'take';
      ui.statusLabel.textContent = statusText || 'Waiting for your approval';
    } else if (mode === 'agent_acting') {
      ui.logoIcon.style.display = 'none';
      ui.dot.style.display = 'inline-block';
      ui.btnText.textContent = 'Take Control';
      ui.btnKbd.style.display = 'inline-block';
      ui.btn.dataset.kind = 'take';
      if (statusText) {
        ui.statusLabel.textContent = statusText;
      } else if (prevMode !== 'agent_acting') {
        ui.statusLabel.textContent = 'Baton acting…';
      }
    } else {
      ui.logoIcon.style.display = 'inline-flex';
      ui.dot.style.display = 'none';
      ui.btnText.textContent = 'Take Control';
      ui.btnKbd.style.display = 'inline-block';
      ui.btn.dataset.kind = 'take';
      ui.statusLabel.textContent =
        statusText || 'Baton controlling · click page to take over';
    }
  }

  function syncHostParent(ui: MountedUi): void {
    const modals = document.querySelectorAll('dialog:modal');
    const targetParent =
      modals.length > 0 ? modals[modals.length - 1] : document.documentElement;
    if (targetParent && ui.host.parentElement !== targetParent) {
      targetParent.appendChild(ui.host);
      if (ui.host.style.display === 'block') {
        setHostVisibility(ui, true, true);
      }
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
    const popHost = host as HTMLElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
    };
    if (typeof popHost.showPopover === 'function') {
      host.setAttribute('popover', 'manual');
    }
    host.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;pointer-events:none;display:none;margin:0;padding:0;border:0;background:transparent;width:100vw;height:100vh;overflow:visible;';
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
      .baton-border {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2;
        box-sizing: border-box;
        border: 3px solid rgba(59, 130, 246, 0.58);
        box-shadow: inset 0 0 24px rgba(59, 130, 246, 0.2);
        transition: border-color 180ms ease, box-shadow 180ms ease;
      }
      .baton-border[data-active="true"] {
        border-color: rgba(37, 99, 235, 0.92);
        box-shadow: inset 0 0 36px rgba(37, 99, 235, 0.34);
      }
      .baton-border[data-mode="user_control"] {
        border-color: rgba(245, 158, 11, 0.76);
        box-shadow: inset 0 0 24px rgba(245, 158, 11, 0.22);
      }
      .baton-border[data-mode="approval_required"] {
        border-color: rgba(168, 85, 247, 0.85);
        box-shadow: inset 0 0 28px rgba(168, 85, 247, 0.28);
      }
      .baton-approval-card {
        position: fixed;
        left: 50%;
        bottom: 74px;
        z-index: 5;
        transform: translateX(-50%);
        pointer-events: auto;
        display: none;
        flex-direction: column;
        gap: 8px;
        min-width: 290px;
        max-width: 440px;
        padding: 13px 16px;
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
        z-index: 3;
        pointer-events: none;
        transform: translate3d(-120px, -120px, 0);
        transition: transform 45ms linear;
        opacity: 0;
        display: inline-flex;
        align-items: flex-start;
      }
      .baton-cursor[data-shown="true"] {
        opacity: 1;
      }
      .baton-cursor-ring {
        position: absolute;
        left: -6px;
        top: -6px;
        width: 14px;
        height: 14px;
        border-radius: 50%;
        border: 2px solid #38bdf8;
        opacity: 0;
        transform: scale(0.5);
        transition: transform 140ms ease-out, opacity 140ms ease-out;
      }
      .baton-cursor[data-pressed="true"] .baton-cursor-ring {
        opacity: 0.9;
        transform: scale(1.65);
      }
      .baton-cursor-arrow {
        filter: drop-shadow(0 2px 6px rgba(15, 23, 42, 0.35));
        transition: transform 80ms ease;
      }
      .baton-cursor[data-pressed="true"] .baton-cursor-arrow {
        transform: scale(0.88);
      }
      .baton-cursor-badge {
        margin-left: -4px;
        margin-top: 14px;
        padding: 1px 6px;
        border-radius: 999px;
        background: #2563eb;
        color: #ffffff;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 9.5px;
        font-weight: 700;
        letter-spacing: 0.04em;
        line-height: 13px;
        border: 1.5px solid #ffffff;
        box-shadow: 0 3px 8px rgba(37, 99, 235, 0.45);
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
        gap: 9px;
        padding: 7px 10px 7px 12px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.94);
        color: #f8fafc;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 12.5px;
        font-weight: 500;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
        border: 1px solid rgba(148, 163, 184, 0.25);
        backdrop-filter: blur(8px);
      }
      .baton-logo {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 16px;
        height: 16px;
        flex-shrink: 0;
      }
      .baton-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #38bdf8;
        display: none;
        flex-shrink: 0;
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
        padding: 5px 11px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        background: #ef4444;
        color: #ffffff;
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .baton-btn:hover {
        background: #dc2626;
      }
      .baton-kbd {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 10px;
        font-weight: 700;
        line-height: 1;
        padding: 2px 5px;
        border-radius: 4px;
        background: rgba(15, 23, 42, 0.28);
        border: 1px solid rgba(255, 255, 255, 0.25);
        border-bottom-width: 2px;
        color: #ffffff;
      }
      .baton-btn[data-kind="resume"] {
        background: #16a34a;
      }
      .baton-btn[data-kind="resume"]:hover {
        background: #15803d;
      }
      @media (prefers-reduced-motion: reduce) {
        .baton-cursor,
        .baton-border,
        .baton-cursor-ring,
        .baton-cursor-arrow {
          transition: none !important;
        }
      }
      @media print {
        :host,
        .baton-border,
        .baton-pill,
        .baton-cursor,
        .baton-approval-card {
          display: none !important;
        }
      }
    `;

    const shield = document.createElement('div');
    shield.className = 'baton-shield';

    const border = document.createElement('div');
    border.className = 'baton-border';

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svgEl = (
      tag: string,
      attrs: Record<string, string>,
      children: SVGElement[] = [],
    ): SVGElement => {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, v);
      }
      for (const child of children) {
        el.appendChild(child);
      }
      return el;
    };

    const cursor = document.createElement('div');
    cursor.className = 'baton-cursor';
    const cursorRing = document.createElement('span');
    cursorRing.className = 'baton-cursor-ring';
    const cursorArrow = svgEl(
      'svg',
      {
        class: 'baton-cursor-arrow',
        width: '22',
        height: '22',
        viewBox: '0 0 24 24',
        fill: 'none',
      },
      [
        svgEl('path', {
          d: 'M4 3L19 11L12 13L9 20L4 3Z',
          fill: '#2563EB',
          stroke: '#FFFFFF',
          'stroke-width': '1.8',
          'stroke-linejoin': 'round',
        }),
      ],
    );
    const cursorBadge = document.createElement('span');
    cursorBadge.className = 'baton-cursor-badge';
    cursorBadge.textContent = 'AI';
    cursor.append(cursorRing, cursorArrow, cursorBadge);

    const pill = document.createElement('div');
    pill.className = 'baton-pill';
    const logoIcon = document.createElement('span');
    logoIcon.className = 'baton-logo';
    logoIcon.appendChild(
      svgEl(
        'svg',
        {
          viewBox: '0 0 128 128',
          width: '16',
          height: '16',
          fill: 'none',
        },
        [
          svgEl('g', { transform: 'rotate(-45 60 62)' }, [
            svgEl('rect', { x: '16', y: '34', width: '24', height: '20', rx: '10', fill: '#38BDF8' }),
            svgEl('rect', { x: '49', y: '34', width: '52', height: '20', rx: '10', fill: '#3B82F6' }),
            svgEl('rect', { x: '16', y: '66', width: '52', height: '20', rx: '10', fill: '#3B82F6' }),
            svgEl('rect', { x: '77', y: '66', width: '24', height: '20', rx: '10', fill: '#38BDF8' }),
          ]),
          svgEl('circle', { cx: '101', cy: '103', r: '10.5', fill: '#22C55E' }),
        ],
      ),
    );
    const dot = document.createElement('span');
    dot.className = 'baton-dot';
    const statusLabel = document.createElement('span');
    statusLabel.className = 'baton-status';
    const btn = document.createElement('button');
    btn.className = 'baton-btn';
    btn.type = 'button';
    const btnText = document.createElement('span');
    const btnKbd = document.createElement('kbd');
    btnKbd.className = 'baton-kbd';
    btnKbd.textContent = 'Esc';
    btn.append(btnText, btnKbd);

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

    pill.append(logoIcon, dot, statusLabel, btn);
    shadow.append(style, shield, border, cursor, approvalCard, pill);
    document.documentElement.appendChild(host);

    const ui: MountedUi = {
      host,
      shadow,
      shield,
      cursor,
      pill,
      logoIcon,
      dot,
      statusLabel,
      btn,
      btnText,
      btnKbd,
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

    // Intercept user interactions in window capture phase (installed once)
    // so we never mount a full-screen pointer-events:auto shield that breaks CSS :hover.
    if (!listenersInstalled) {
      listenersInstalled = true;
      const isIdleUserEvent = (e: Event): boolean =>
        Boolean(
          mounted &&
            mounted.host.isConnected &&
            mounted.host.style.display !== 'none' &&
            mounted.mode === 'agent_idle' &&
            e.isTrusted &&
            !e.composedPath().includes(mounted.host),
        );

      const blockIdleEvent = (e: Event) => {
        if (!isIdleUserEvent(e)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      for (const type of [
        'wheel',
        'touchmove',
        'touchstart',
        'touchend',
        'pointerdown',
        'pointerup',
        'mousedown',
        'mouseup',
        'dblclick',
        'auxclick',
        'contextmenu',
        'dragstart',
        'drop',
        'selectstart',
        'keyup',
        'keypress',
        'beforeinput',
        'paste',
        'copy',
        'cut',
      ]) {
        window.addEventListener(type, blockIdleEvent, { capture: true, passive: false });
      }

      // Only left-button clicks on an already-focused window hand control to user.
      window.addEventListener(
        'click',
        (e) => {
          if (!isIdleUserEvent(e)) return;
          if ((e as MouseEvent).button !== 0) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          window.__batonOverlayEvent?.('takeControlPage');
        },
        true,
      );

      // Physical Esc hotkey takes control cleanly; block other keys while idle.
      window.addEventListener(
        'keydown',
        (e) => {
          if (!mounted || !mounted.host.isConnected) return;
          if (mounted.host.style.display === 'none') return;
          if (!e.isTrusted) return;
          if (
            e.key === 'Escape' &&
            (mounted.mode === 'agent_idle' || mounted.mode === 'approval_required')
          ) {
            e.preventDefault();
            e.stopImmediatePropagation();
            applyModeToUi(mounted, 'user_control');
            window.__batonOverlayEvent?.('takeControl');
            return;
          }
          if (isIdleUserEvent(e)) {
            e.preventDefault();
            e.stopImmediatePropagation();
          }
        },
        true,
      );

      // Re-promote top-layer popover when page opens another popover or fullscreen changes.
      document.addEventListener(
        'toggle',
        (e) => {
          if (!mounted || !mounted.host.isConnected) return;
          if (mounted.host.style.display !== 'block') return;
          if (e.target === mounted.host) return;
          const now = Date.now();
          if (now - lastToggleRepromoteAt < 500) return;
          lastToggleRepromoteAt = now;
          setHostVisibility(mounted, true, true);
        },
        true,
      );
      document.addEventListener('fullscreenchange', () => {
        if (!mounted || !mounted.host.isConnected) return;
        if (mounted.host.style.display !== 'block') return;
        setHostVisibility(mounted, true, true);
      });
    }

    if (modalObserver) {
      modalObserver.disconnect();
    }
    if (typeof MutationObserver === 'function') {
      modalObserver = new MutationObserver(() => {
        if (mounted && mounted.host.isConnected) {
          syncHostParent(mounted);
        }
      });
      modalObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['open'],
      });
    }
    syncHostParent(ui);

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

  function setHostVisibility(ui: MountedUi, shown: boolean, repromote = false): void {
    const wasShown = ui.host.style.display === 'block';
    const popHost = ui.host as HTMLElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
    };
    if (!shown) {
      stopCursorAnimation(ui);
      if (typeof popHost.hidePopover === 'function') {
        try {
          popHost.hidePopover();
        } catch {}
      }
      ui.host.style.display = 'none';
      return;
    }
    ui.host.style.display = 'block';
    if (typeof popHost.showPopover === 'function') {
      if (wasShown && repromote && typeof popHost.hidePopover === 'function') {
        const isOpen =
          typeof ui.host.matches === 'function' ? ui.host.matches(':popover-open') : true;
        if (isOpen) {
          try {
            popHost.hidePopover();
          } catch {}
        }
      }
      try {
        popHost.showPopover();
      } catch {}
    }
  }

  let pointerQueue: Promise<void> = Promise.resolve();

  window.__batonOverlay = {
    setState(state) {
      const ui = ensureMounted();
      if (!ui) return;
      if (state.shown !== undefined) {
        setHostVisibility(ui, state.shown, Boolean(state.active));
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
      if (!ui || ui.mode === 'user_control') return;
      setHostVisibility(ui, true);
      ui.cursor.dataset.shown = 'true';
      if (cursorIdleTimer !== null) {
        clearTimeout(cursorIdleTimer);
        cursorIdleTimer = null;
      }
      const gen = pointerGen;

      pointerQueue = pointerQueue.then(async () => {
        for (const step of steps) {
          if (gen !== pointerGen || ui.mode === 'user_control' || ui.host.style.display === 'none') {
            return;
          }
          ui.cursor.style.transform = `translate3d(${Math.round(step.x)}px, ${Math.round(step.y)}px, 0)`;
          if (step.kind === 'down') {
            ui.cursor.dataset.pressed = 'true';
          } else if (step.kind === 'up') {
            ui.cursor.dataset.pressed = 'false';
          }
          await new Promise((r) => setTimeout(r, step.kind === 'move' ? 8 : 30));
        }
        if (gen === pointerGen) {
          cursorIdleTimer = setTimeout(() => {
            if (gen === pointerGen) {
              ui.cursor.dataset.shown = 'false';
            }
          }, 1500);
        }
      });
    },
    requestApproval(req) {
      const ui = ensureMounted();
      if (!ui) return;
      setHostVisibility(ui, true, true);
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
