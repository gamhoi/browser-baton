import { randomUUID } from 'node:crypto';
import type {
  ElementRef,
  MouseButton,
  NativeDialogInfo,
  ObservationResult,
  PointerMotionProfile,
  ProgramResult,
  ProgramStep,
  TabInfo,
  TypedReceipt,
  TypingMode,
  WaitCondition,
} from '../shared/protocol.js';
import {
  checkElementState,
  detectBlankTargetClick,
  resolveActionablePoint,
  resolveElementObjectId,
} from './actionability.js';
import { observePage } from './ax-observe.js';
import { captureScreenshot } from './capture.js';
import type { CdpTransport } from './cdp.js';
import { selectNativeOption } from './closed-select.js';
import {
  clickAtPoint,
  fillElement,
  pressKeyChord,
  scrollView,
  type Point,
} from './input.js';
import { runPageProgram } from './page-program.js';
import { RefRegistry } from './refs.js';
import { TabLifecycleTracker } from './settlement.js';

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class BrowserCoreEngine {
  readonly refs = new RefRegistry();
  readonly lifecycle: TabLifecycleTracker;
  private readonly lastPointerByTab = new Map<number, Point>();
  private readonly userPausedTabs = new Set<number>();
  private readonly activeNativeDialogByTab = new Map<number, NativeDialogInfo>();
  private readonly consecutiveNoEffectClicksByTab = new Map<number, number>();
  private readonly resumeWaiters = new Map<
    number,
    Set<(info: { reason?: string }) => void>
  >();
  private readonly approvalWaiters = new Map<
    string,
    { tabId: number; resolve: (approved: boolean) => void }
  >();

  constructor(private readonly transport: CdpTransport) {
    this.lifecycle = new TabLifecycleTracker(transport);
    this.transport.onEvent?.((ev) => {
      if (ev.method === 'FedCm.dialogShown') {
        const p = (ev.params ?? {}) as {
          dialogId?: string;
          dialogType?: string;
          title?: string;
          subtitle?: string;
        };
        this.activeNativeDialogByTab.set(ev.tabId, {
          dialogId: typeof p.dialogId === 'string' ? p.dialogId : undefined,
          type: typeof p.dialogType === 'string' && p.dialogType ? p.dialogType : 'fedcm',
          title: typeof p.title === 'string' ? p.title : undefined,
          subtitle: typeof p.subtitle === 'string' ? p.subtitle : undefined,
        });
      } else if (ev.method === 'FedCm.dialogClosed') {
        this.activeNativeDialogByTab.delete(ev.tabId);
      } else if (ev.method === 'Page.frameNavigated') {
        const frame = (ev.params as { frame?: { parentId?: string } } | undefined)?.frame;
        if (frame && !frame.parentId) {
          this.activeNativeDialogByTab.delete(ev.tabId);
          this.consecutiveNoEffectClicksByTab.delete(ev.tabId);
        }
      }
    });
    this.transport.onTabDetached?.(({ tabId }) => {
      this.cleanupTabState(tabId, 'tab_detached');
    });
    this.transport.onUserPaused?.(({ tabId }) => {
      this.userPausedTabs.add(tabId);
    });
    this.transport.onUserResumed?.(({ tabId, reason }) => {
      this.userPausedTabs.delete(tabId);
      this.activeNativeDialogByTab.delete(tabId);
      this.consecutiveNoEffectClicksByTab.delete(tabId);
      const waiters = this.resumeWaiters.get(tabId);
      if (waiters) {
        this.resumeWaiters.delete(tabId);
        for (const resolve of waiters) {
          resolve({ reason });
        }
      }
    });
    this.transport.onApprovalDecision?.(({ approvalId, approved }) => {
      const waiter = this.approvalWaiters.get(approvalId);
      if (waiter) {
        this.approvalWaiters.delete(approvalId);
        waiter.resolve(approved);
      }
    });
  }

  private cleanupTabState(tabId: number, reason: string): void {
    this.refs.clearTab(tabId);
    this.lifecycle.clearTab(tabId);
    this.lastPointerByTab.delete(tabId);
    this.userPausedTabs.delete(tabId);
    this.activeNativeDialogByTab.delete(tabId);
    this.consecutiveNoEffectClicksByTab.delete(tabId);
    const waiters = this.resumeWaiters.get(tabId);
    if (waiters) {
      this.resumeWaiters.delete(tabId);
      for (const resolve of waiters) {
        resolve({ reason });
      }
    }
    for (const [approvalId, waiter] of this.approvalWaiters.entries()) {
      if (waiter.tabId === tabId) {
        this.approvalWaiters.delete(approvalId);
        waiter.resolve(false);
      }
    }
  }

  getNavSeq(tabId: number): number {
    return this.lifecycle.getNavSeq(tabId);
  }

  getPausedTabIds(): number[] {
    return [...this.userPausedTabs];
  }

  clearUserPause(tabId: number): void {
    this.userPausedTabs.delete(tabId);
  }

  isConnected(): boolean {
    return this.transport.isConnected();
  }

  async listTabs(): Promise<TabInfo[]> {
    const res = await this.transport.hostCall('tabs.list', {});
    return Array.isArray(res) ? (res as TabInfo[]) : [];
  }

  async resolveTargetTabId(tabId?: number): Promise<number> {
    if (tabId !== undefined) return tabId;
    const tabs = await this.listTabs();
    const attachedActive = tabs.find((t) => t.attached && t.active);
    if (attachedActive) return attachedActive.tabId;
    const attachedAny = tabs.find((t) => t.attached);
    if (attachedAny) return attachedAny.tabId;
    const active = tabs.find((t) => t.active && !t.url.startsWith('chrome://'));
    if (active) return active.tabId;
    throw new Error('No suitable browser tab found. Create or activate an http/https tab first.');
  }

  async ensureAttached(tabId: number): Promise<void> {
    await this.transport.hostCall('tabs.attach', { tabId });
  }

  private pausedReceipt(action: string, tabId: number): TypedReceipt {
    return {
      kind: 'userPaused',
      action,
      tabId,
      message:
        'User is currently in control of this tab. Wait for user to click "Give Control Back" or switch tabs.',
    };
  }

  async withInputBracket<T>(
    tabId: number,
    statusText: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    await this.ensureAttached(tabId);
    await this.transport
      .hostCall('overlay.state', {
        tabId,
        shown: true,
        active: true,
        mode: 'agent_acting',
        statusText,
      })
      .catch(() => {});
    await this.transport
      .hostCall('input.bracketStart', { tabId })
      .catch(() => {});
    try {
      return await fn();
    } finally {
      await this.transport
        .hostCall('input.bracketEnd', { tabId })
        .catch(() => {});
      if (!this.userPausedTabs.has(tabId)) {
        await this.transport
          .hostCall('overlay.state', {
            tabId,
            shown: true,
            active: false,
            mode: 'agent_idle',
          })
          .catch(() => {});
      }
    }
  }

  async createTab(url?: string, active = true): Promise<TabInfo> {
    const tab = (await this.transport.hostCall('tabs.create', {
      url,
      active,
    })) as TabInfo;
    return tab;
  }

  async activateTab(tabId: number): Promise<void> {
    await this.transport.hostCall('tabs.activate', { tabId });
  }

  async closeTab(tabId: number): Promise<void> {
    this.cleanupTabState(tabId, 'tab_closed');
    await this.transport.hostCall('tabs.close', { tabId });
  }

  async detachTab(tabId: number): Promise<void> {
    this.cleanupTabState(tabId, 'tab_detached');
    await this.transport.hostCall('tabs.detach', { tabId });
  }

  async navigate(
    tabId: number,
    action:
      | { kind: 'url'; url: string }
      | { kind: 'back' }
      | { kind: 'forward' }
      | { kind: 'reload' },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('navigate', tabId);
    }
    return this.withInputBracket(tabId, 'Navigating…', async () => {
      const before = this.lifecycle.snapshotState(tabId);
      if (action.kind === 'url') {
        const parsed = new URL(action.url);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          return {
            kind: 'actionRefused',
            action: 'navigate',
            tabId,
            reason: 'unsupported_protocol',
            message: `Only http/https URLs are permitted (got ${parsed.protocol}).`,
          };
        }
        await this.transport.send(tabId, 'Page.navigate', { url: action.url });
      } else if (action.kind === 'reload') {
        await this.transport.send(tabId, 'Page.reload', {});
      } else {
        const hist = await this.transport.send<{
          currentIndex: number;
          entries: Array<{ id: number }>;
        }>(tabId, 'Page.getNavigationHistory', {});
        const nextIdx =
          action.kind === 'back' ? hist.currentIndex - 1 : hist.currentIndex + 1;
        const entry = hist.entries?.[nextIdx];
        if (!entry) {
          return {
            kind: 'actionRefused',
            action: 'navigate',
            tabId,
            reason: 'history_boundary',
            message: `Cannot navigate ${action.kind}: at history boundary.`,
          };
        }
        await this.transport.send(tabId, 'Page.navigateToHistoryEntry', {
          entryId: entry.id,
        });
      }

      const settled = await this.lifecycle.waitForSettlement(tabId, before, {
        timeoutMs: 6000,
        minWaitMs: 120,
      });
      await this.waitForLoadQuiescence(tabId, 2000);
      const observation = await this.observe(tabId, { includeScreenshot: false });
      return {
        kind: 'finished',
        action: 'navigate',
        tabId,
        changed: true,
        observedValue: observation.url,
        transition: settled.transition,
        readiness: settled.readiness,
        observation,
      };
    });
  }

  private async waitForLoadQuiescence(tabId: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await this.transport
        .send<{ result?: { value?: string } }>(tabId, 'Runtime.evaluate', {
          expression: 'document.readyState',
          returnByValue: true,
        })
        .catch(() => undefined);
      if (res?.result?.value === 'complete') {
        await sleep(150);
        return;
      }
      await sleep(120);
    }
  }

  async observe(
    tabId: number,
    options: {
      includeScreenshot?: boolean;
      fullPage?: boolean;
      maxLines?: number;
      offsetLines?: number;
    } = {},
  ): Promise<ObservationResult> {
    await this.ensureAttached(tabId);
    const obs = await observePage(this.transport, this.refs, tabId, {
      maxLines: options.maxLines,
      offsetLines: options.offsetLines,
    });
    const nativeDialog = this.activeNativeDialogByTab.get(tabId);
    if (nativeDialog && !obs.signals.some((s) => s.kind === 'nativeDialog')) {
      const desc = [nativeDialog.type, nativeDialog.title, nativeDialog.subtitle]
        .filter((v): v is string => Boolean(v && v.trim()))
        .join(': ');
      obs.signals.push({
        kind: 'nativeDialog',
        detail:
          desc ||
          'Chrome native dialog active; ask the user to handle it and call browser_wait_for_resume.',
      });
    }
    if (options.includeScreenshot) {
      const shot = await captureScreenshot(this.transport, tabId, {
        fullPage: options.fullPage,
        redactPasswords: true,
      });
      obs.screenshotBase64 = shot.base64;
      obs.screenshotMimeType = shot.mimeType;
      obs.redactionsPresent = shot.redactionsPresent;
    }
    return obs;
  }

  async requestApproval(
    tabId: number,
    title: string,
    detail?: string,
    timeoutMs = 120_000,
  ): Promise<boolean> {
    await this.ensureAttached(tabId);
    const approvalId = randomUUID();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.approvalWaiters.delete(approvalId);
        resolve(false);
      }, timeoutMs);

      this.approvalWaiters.set(approvalId, {
        tabId,
        resolve: (approved) => {
          clearTimeout(timer);
          resolve(approved);
        },
      });

      this.transport
        .hostCall('overlay.requestApproval', {
          tabId,
          approvalId,
          title,
          detail,
        })
        .catch(() => {
          const pending = this.approvalWaiters.get(approvalId);
          if (pending) {
            this.approvalWaiters.delete(approvalId);
            clearTimeout(timer);
            resolve(false);
          }
        });
    });
  }

  async waitForUserResume(
    tabId: number,
    options: {
      prompt?: string;
      timeoutMs?: number;
      requireUserAction?: boolean;
      includeScreenshot?: boolean;
    } = {},
  ): Promise<TypedReceipt> {
    await this.ensureAttached(tabId);
    const timeoutMs = options.timeoutMs ?? 300_000;

    if (!this.userPausedTabs.has(tabId)) {
      if (!options.requireUserAction) {
        const observation = await this.observe(tabId, {
          includeScreenshot: options.includeScreenshot ?? false,
        });
        return {
          kind: 'finished',
          action: 'waitForResume',
          tabId,
          changed: false,
          message: 'Tab is already under agent control.',
          observation,
        };
      }
      this.userPausedTabs.add(tabId);
      await this.transport
        .hostCall('overlay.state', {
          tabId,
          shown: true,
          active: false,
          mode: 'user_control',
          statusText:
            options.prompt || 'Your turn — click Give Control Back when done',
        })
        .catch(() => {});
    }

    const result = await new Promise<{ timedOut: boolean; reason?: string }>((resolve) => {
      let waiterFn: (info: { reason?: string }) => void;
      const timer = setTimeout(() => {
        const set = this.resumeWaiters.get(tabId);
        if (set) {
          set.delete(waiterFn);
          if (set.size === 0) this.resumeWaiters.delete(tabId);
        }
        resolve({ timedOut: true });
      }, timeoutMs);

      waiterFn = (info) => {
        clearTimeout(timer);
        resolve({ timedOut: false, reason: info.reason });
      };

      let set = this.resumeWaiters.get(tabId);
      if (!set) {
        set = new Set();
        this.resumeWaiters.set(tabId, set);
      }
      set.add(waiterFn);
    });

    if (result.timedOut) {
      return {
        kind: 'failed',
        action: 'waitForResume',
        tabId,
        reason: 'timed_out',
        message: `Timed out waiting for user to give control back after ${timeoutMs}ms.`,
      };
    }

    await sleep(150);
    const observation = await this.observe(tabId, {
      includeScreenshot: options.includeScreenshot ?? false,
    });
    return {
      kind: 'finished',
      action: 'waitForResume',
      tabId,
      changed: true,
      reason: result.reason ?? 'user_resumed',
      observation,
    };
  }

  private async captureClickStateSnapshot(
    tabId: number,
    sessionId?: string,
  ): Promise<string | null> {
    try {
      const res = await this.transport.send<{ result?: { value?: unknown } }>(
        tabId,
        'Runtime.evaluate',
        {
          expression: `(() => {
            let active = document.activeElement;
            for (let d = 0; active && active.shadowRoot && active.shadowRoot.activeElement && d < 16; d++) {
              active = active.shadowRoot.activeElement;
            }
            const activeDesc = active
              ? [
                  active.tagName,
                  active.id || '',
                  active.getAttribute?.('name') || '',
                  active.getAttribute?.('role') || '',
                  active.getAttribute?.('aria-label') || '',
                  (active.textContent || '').trim().slice(0, 40),
                ].join(':')
              : '';
            const openDialogs = document.querySelectorAll('dialog[open], [role="dialog"]').length;
            const nodeCount = document.querySelectorAll('*').length;
            const textLen = document.body ? (document.body.innerText || '').length : 0;
            return {
              __batonClickState: true,
              sig: [
                location.href,
                activeDesc,
                nodeCount,
                textLen,
                openDialogs,
                Math.round(window.scrollX),
                Math.round(window.scrollY),
              ].join('|'),
            };
          })()`,
          returnByValue: true,
        },
        sessionId,
      );
      const val = res?.result?.value as { __batonClickState?: unknown; sig?: unknown } | undefined;
      if (val && typeof val === 'object' && val.__batonClickState === true && typeof val.sig === 'string') {
        return val.sig;
      }
      return null;
    } catch {
      return null;
    }
  }

  async click(
    tabId: number,
    options: {
      ref?: ElementRef;
      x?: number;
      y?: number;
      button?: MouseButton;
      clickCount?: number;
      motionProfile?: PointerMotionProfile;
      observeAfter?: boolean;
      requireApproval?: boolean;
      approvalPrompt?: string;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('click', tabId);
    }

    if (options.requireApproval) {
      const targetDesc = options.ref
        ? `Target ref: ${options.ref}`
        : `Target point: (${options.x}, ${options.y})`;
      const approved = await this.requestApproval(
        tabId,
        options.approvalPrompt || 'Approve agent click?',
        targetDesc,
      );
      if (!approved) {
        return {
          kind: 'approvalRequired',
          action: 'click',
          tabId,
          reason: 'user_denied',
          message: 'User denied or timed out on approval prompt.',
        };
      }
    }

    return this.withInputBracket(tabId, 'Clicking…', async () => {
      const before = this.lifecycle.snapshotState(tabId);
      let targetPoint: Point | undefined;
      let targetSessionId: string | undefined;
      let opensNewTab = false;

      if (options.ref) {
        const entry = this.refs.resolve(tabId, options.ref);
        if (!entry) {
          return {
            kind: 'staleRef',
            action: 'click',
            tabId,
            message: `Unknown or stale element ref "${options.ref}". Run browser_observe to refresh refs.`,
          };
        }
        targetSessionId = entry.sessionId;
        const resolved = await resolveActionablePoint(this.transport, tabId, entry);
        if (!resolved.actionable || resolved.x === undefined || resolved.y === undefined) {
          if (resolved.obscuredBy) {
            return {
              kind: 'obscuredBy',
              action: 'click',
              tabId,
              obscuredBy: resolved.obscuredBy,
              reason: resolved.reason,
              message: `Element ${options.ref} is obscured by <${resolved.obscuredBy.tag}>.`,
            };
          }
          return {
            kind: 'actionRefused',
            action: 'click',
            tabId,
            reason: resolved.reason ?? 'not_actionable',
            message: `Element ${options.ref} is not actionable (${resolved.reason}).`,
          };
        }
        targetPoint = { x: resolved.x, y: resolved.y };
        const blankInfo = await detectBlankTargetClick(this.transport, tabId, entry).catch(
          () => ({ opensNewTab: false }),
        );
        opensNewTab = blankInfo.opensNewTab;
      } else if (options.x !== undefined && options.y !== undefined) {
        targetPoint = { x: options.x, y: options.y };
      } else {
        return {
          kind: 'actionRefused',
          action: 'click',
          tabId,
          reason: 'missing_target',
          message: 'Provide either ref or (x, y) coordinates.',
        };
      }

      const beforeClickState = await this.captureClickStateSnapshot(tabId, targetSessionId);

      const from = this.lastPointerByTab.get(tabId) ?? {
        x: Math.max(0, targetPoint.x - 120),
        y: Math.max(0, targetPoint.y - 80),
      };
      const landed = await clickAtPoint(this.transport, tabId, targetPoint, from, {
        button: options.button,
        clickCount: options.clickCount,
        motionProfile: options.motionProfile,
        sessionId: targetSessionId,
      });
      this.lastPointerByTab.set(tabId, landed);

      const settled = await this.lifecycle.waitForSettlement(tabId, before, {
        timeoutMs: 4000,
        minWaitMs: 120,
      });

      let actuallyChanged = settled.transition !== 'noNavigation' || opensNewTab;
      if (!actuallyChanged && beforeClickState !== null) {
        const afterClickState = await this.captureClickStateSnapshot(tabId, targetSessionId);
        actuallyChanged = afterClickState === null ? true : afterClickState !== beforeClickState;
      } else if (!actuallyChanged) {
        actuallyChanged = true;
      }

      const activeDialog = this.activeNativeDialogByTab.get(tabId);
      const observation = options.observeAfter
        ? await this.observe(tabId, { includeScreenshot: false })
        : undefined;

      if (actuallyChanged && !activeDialog) {
        this.consecutiveNoEffectClicksByTab.delete(tabId);
        return {
          kind: 'finished',
          action: 'click',
          tabId,
          changed: true,
          transition: settled.transition,
          readiness: settled.readiness,
          openedNewTab: opensNewTab || undefined,
          observation,
        };
      }

      const noEffectCount = (this.consecutiveNoEffectClicksByTab.get(tabId) ?? 0) + 1;
      this.consecutiveNoEffectClicksByTab.set(tabId, noEffectCount);

      if (activeDialog) {
        return {
          kind: 'finished',
          action: 'click',
          tabId,
          changed: actuallyChanged,
          userActionRequired: true,
          nativeDialog: activeDialog,
          reason: 'native_dialog_blocking',
          message:
            'A Chrome browser-native dialog is active and may be blocking interaction. Inform the user to dismiss or handle the dialog, then wait with browser_wait_for_resume.',
          transition: settled.transition,
          readiness: settled.readiness,
          openedNewTab: opensNewTab || undefined,
          observation,
        };
      }

      if (noEffectCount >= 2) {
        return {
          kind: 'finished',
          action: 'click',
          tabId,
          changed: false,
          userActionRequired: true,
          reason: 'possible_native_dialog_blocking',
          message:
            'Multiple clicks had no observable effect (focus, DOM, and URL unchanged). A Chrome browser-native modal (such as Google Password Manager Sign-in, Passkey, or Permission prompt) may be blocking the page. Inform the user to dismiss/handle it or click Take Control, then wait with browser_wait_for_resume.',
          transition: settled.transition,
          readiness: settled.readiness,
          observation,
        };
      }

      return {
        kind: 'finished',
        action: 'click',
        tabId,
        changed: false,
        reason: 'no_effect',
        message:
          'Click dispatched but produced no observable focus, DOM, or navigation change. If retrying also has no effect, a Chrome browser-native modal may be blocking the page.',
        transition: settled.transition,
        readiness: settled.readiness,
        observation,
      };
    });
  }

  async fill(
    tabId: number,
    options: {
      ref: ElementRef;
      value: string;
      clear?: boolean;
      submit?: boolean;
      typingMode?: TypingMode;
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('fill', tabId);
    }

    return this.withInputBracket(tabId, 'Typing…', async () => {
      const entry = this.refs.resolve(tabId, options.ref);
      if (!entry) {
        return {
          kind: 'staleRef',
          action: 'fill',
          tabId,
          message: `Unknown or stale element ref "${options.ref}". Run browser_observe first.`,
        };
      }

      const resolved = await resolveActionablePoint(this.transport, tabId, entry);
      if (!resolved.actionable) {
        if (resolved.obscuredBy) {
          return {
            kind: 'obscuredBy',
            action: 'fill',
            tabId,
            obscuredBy: resolved.obscuredBy,
            reason: resolved.reason,
            message: `Element ${options.ref} is obscured by <${resolved.obscuredBy.tag}>.`,
          };
        }
        return {
          kind: 'actionRefused',
          action: 'fill',
          tabId,
          reason: resolved.reason,
          message: `Element ${options.ref} is not actionable (${resolved.reason}).`,
        };
      }

      const before = this.lifecycle.snapshotState(tabId);
      const res = await fillElement(this.transport, tabId, entry, options.value, {
        clear: options.clear,
        submit: options.submit,
        typingMode: options.typingMode,
      });

      const settled = options.submit
        ? await this.lifecycle.waitForSettlement(tabId, before, {
            timeoutMs: 4000,
            minWaitMs: 120,
          })
        : { transition: 'noNavigation' as const, readiness: 'ready' as const };

      const observation = options.observeAfter
        ? await this.observe(tabId, { includeScreenshot: false })
        : undefined;

      return {
        kind: 'finished',
        action: 'fill',
        tabId,
        changed: res.changed,
        observedValue: res.observedValue,
        transition: settled.transition,
        readiness: settled.readiness,
        observation,
      };
    });
  }

  async select(
    tabId: number,
    options: {
      ref: ElementRef;
      value: string;
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('select', tabId);
    }
    return this.withInputBracket(tabId, 'Selecting option…', async () => {
      const entry = this.refs.resolve(tabId, options.ref);
      if (!entry) {
        return {
          kind: 'staleRef',
          action: 'select',
          tabId,
          message: `Unknown or stale element ref "${options.ref}". Run browser_observe first.`,
        };
      }

      const before = this.lifecycle.snapshotState(tabId);
      const receipt = await selectNativeOption(
        this.transport,
        tabId,
        entry,
        options.value,
      );
      if (receipt.kind === 'finished') {
        const settled = await this.lifecycle.waitForSettlement(tabId, before, {
          timeoutMs: 4000,
          minWaitMs: 120,
        });
        receipt.transition = receipt.transition ?? settled.transition;
        receipt.readiness = settled.readiness;
        if (options.observeAfter) {
          receipt.observation = await this.observe(tabId, {
            includeScreenshot: false,
          });
        }
      }
      return receipt;
    });
  }

  async press(
    tabId: number,
    options: {
      key: string;
      ref?: ElementRef;
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('press', tabId);
    }
    return this.withInputBracket(tabId, `Pressing ${options.key}…`, async () => {
      if (options.ref) {
        const entry = this.refs.resolve(tabId, options.ref);
        if (!entry) {
          return {
            kind: 'staleRef',
            action: 'press',
            tabId,
            message: `Unknown or stale element ref "${options.ref}".`,
          };
        }
        await this.transport.send(
          tabId,
          'DOM.focus',
          { backendNodeId: entry.backendNodeId },
          entry.sessionId,
        );
      }

      const before = this.lifecycle.snapshotState(tabId);
      await pressKeyChord(this.transport, tabId, options.key);
      const settled = await this.lifecycle.waitForSettlement(tabId, before, {
        timeoutMs: 4000,
        minWaitMs: 120,
      });

      const observation = options.observeAfter
        ? await this.observe(tabId, { includeScreenshot: false })
        : undefined;

      return {
        kind: 'finished',
        action: 'press',
        tabId,
        changed: true,
        transition: settled.transition,
        readiness: settled.readiness,
        observation,
      };
    });
  }

  async scroll(
    tabId: number,
    options: {
      direction?: 'up' | 'down' | 'left' | 'right';
      pixels?: number;
      ref?: ElementRef;
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('scroll', tabId);
    }
    return this.withInputBracket(tabId, 'Scrolling…', async () => {
      if (options.ref) {
        const entry = this.refs.resolve(tabId, options.ref);
        if (!entry) {
          return {
            kind: 'staleRef',
            action: 'scroll',
            tabId,
            message: `Unknown or stale element ref "${options.ref}".`,
          };
        }
        await this.transport.send(
          tabId,
          'DOM.scrollIntoViewIfNeeded',
          { backendNodeId: entry.backendNodeId },
          entry.sessionId,
        );
      } else {
        await scrollView(this.transport, tabId, {
          direction: options.direction,
          pixels: options.pixels,
        });
      }

      await sleep(140);
      const observation = options.observeAfter
        ? await this.observe(tabId, { includeScreenshot: false })
        : undefined;

      return {
        kind: 'finished',
        action: 'scroll',
        tabId,
        changed: true,
        observation,
      };
    });
  }

  async uploadFiles(
    tabId: number,
    options: {
      ref: ElementRef;
      files: string[];
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('upload', tabId);
    }

    return this.withInputBracket(tabId, 'Uploading file…', async () => {
      const entry = this.refs.resolve(tabId, options.ref);
      if (!entry) {
        return {
          kind: 'staleRef',
          action: 'upload',
          tabId,
          message: `Unknown or stale element ref "${options.ref}". Run browser_observe first.`,
        };
      }

      const objectId = await resolveElementObjectId(this.transport, tabId, entry);
      if (!objectId) {
        return {
          kind: 'actionRefused',
          action: 'upload',
          tabId,
          reason: 'element_detached',
          message: `Element ${options.ref} is detached.`,
        };
      }

      const probe = await this.transport
        .send<{
          result?: { value?: { isSelf: boolean; hasNestedFileInput: boolean } };
        }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration: `function() {
              const isFileInput = (el) =>
                el instanceof HTMLInputElement &&
                String(el.type || '').toLowerCase() === 'file' &&
                !el.disabled &&
                !el.hasAttribute('webkitdirectory');
              if (isFileInput(this)) return { isSelf: true, hasNestedFileInput: false };
              const nested =
                this.querySelector &&
                this.querySelector('input[type="file" i]:enabled:not([webkitdirectory])');
              return { isSelf: false, hasNestedFileInput: Boolean(nested) };
            }`,
            returnByValue: true,
          },
          entry.sessionId,
        )
        .catch(() => undefined);

      const probeVal = probe?.result?.value;
      if (probeVal && !probeVal.isSelf && !probeVal.hasNestedFileInput) {
        return {
          kind: 'actionRefused',
          action: 'upload',
          tabId,
          reason: 'not_file_input',
          message: `Element ${options.ref} is not an enabled <input type="file">.`,
        };
      }

      if (probeVal?.hasNestedFileInput && !probeVal.isSelf) {
        const nestedObj = await this.transport
          .send<{ result?: { objectId?: string } }>(
            tabId,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: `function() {
                return this.querySelector('input[type="file" i]:enabled:not([webkitdirectory])');
              }`,
              returnByValue: false,
            },
            entry.sessionId,
          )
          .catch(() => undefined);
        const childObjectId = nestedObj?.result?.objectId;
        if (!childObjectId) {
          return {
            kind: 'actionRefused',
            action: 'upload',
            tabId,
            reason: 'not_file_input',
            message: `Failed to resolve nested file input inside ${options.ref}.`,
          };
        }
        await this.transport.send(
          tabId,
          'DOM.setFileInputFiles',
          { objectId: childObjectId, files: options.files },
          entry.sessionId,
        );
      } else {
        await this.transport.send(
          tabId,
          'DOM.setFileInputFiles',
          { backendNodeId: entry.backendNodeId, files: options.files },
          entry.sessionId,
        );
      }

      await sleep(150);
      const observation = options.observeAfter
        ? await this.observe(tabId, { includeScreenshot: false })
        : undefined;

      return {
        kind: 'finished',
        action: 'upload',
        tabId,
        changed: true,
        observedValue: options.files.join(', '),
        observation,
      };
    });
  }

  async waitFor(
    tabId: number,
    condition: WaitCondition,
    timeoutMs = 10_000,
  ): Promise<TypedReceipt> {
    await this.ensureAttached(tabId);
    if (condition.kind === 'delay') {
      await sleep(Math.min(condition.durationMs, timeoutMs));
      return { kind: 'finished', action: 'wait', tabId };
    }
    if (condition.kind === 'domStable') {
      const ok = await this.lifecycle.waitForDomStable(
        tabId,
        timeoutMs,
        condition.quietMs ?? 300,
      );
      return ok
        ? { kind: 'finished', action: 'wait', tabId }
        : {
            kind: 'failed',
            action: 'wait',
            tabId,
            reason: 'timed_out',
            message: `Wait condition (domStable) timed out after ${timeoutMs}ms.`,
          };
    }
    if (condition.kind === 'networkIdle') {
      const ok = await this.lifecycle.waitForNetworkIdle(tabId, timeoutMs);
      return ok
        ? { kind: 'finished', action: 'wait', tabId }
        : {
            kind: 'failed',
            action: 'wait',
            tabId,
            reason: 'timed_out',
            message: `Wait condition (networkIdle) timed out after ${timeoutMs}ms.`,
          };
    }

    const deadline = Date.now() + timeoutMs;
    const pollMs = 200;

    while (Date.now() < deadline) {
      if (condition.kind === 'textPresent' || condition.kind === 'textAbsent') {
        const res = await this.transport
          .send<{ result?: { value?: boolean } }>(tabId, 'Runtime.evaluate', {
            expression: `Boolean(document.body && document.body.innerText.includes(${JSON.stringify(
              condition.text,
            )}))`,
            returnByValue: true,
          })
          .catch(() => undefined);
        const found = res?.result?.value === true;
        if (
          (condition.kind === 'textPresent' && found) ||
          (condition.kind === 'textAbsent' && !found)
        ) {
          return { kind: 'finished', action: 'wait', tabId };
        }
      } else if (condition.kind === 'elementState') {
        const entry = this.refs.resolve(tabId, condition.ref);
        if (!entry) {
          return {
            kind: 'staleRef',
            action: 'wait',
            tabId,
            message: `Unknown or stale element ref "${condition.ref}".`,
          };
        }
        const st = await checkElementState(
          this.transport,
          tabId,
          entry,
          condition.expectedValue,
        );
        const matched =
          (condition.state === 'visible' && st.live && st.visible) ||
          (condition.state === 'hidden' && (!st.live || !st.visible)) ||
          (condition.state === 'enabled' && st.live && !st.disabled) ||
          (condition.state === 'valueEquals' && st.live && st.valueMatches);
        if (matched) {
          return {
            kind: 'finished',
            action: 'wait',
            tabId,
            observedValue: st.value,
          };
        }
      }

      await sleep(pollMs);
    }

    return {
      kind: 'failed',
      action: 'wait',
      tabId,
      reason: 'timed_out',
      message: `Wait condition (${condition.kind}) timed out after ${timeoutMs}ms.`,
    };
  }

  async capture(
    tabId: number,
    options: { fullPage?: boolean; ref?: ElementRef; redactPasswords?: boolean } = {},
  ) {
    await this.ensureAttached(tabId);
    const refEntry = options.ref ? this.refs.resolve(tabId, options.ref) : undefined;
    if (options.ref && !refEntry) {
      throw new Error(`Unknown or stale element ref "${options.ref}".`);
    }
    return captureScreenshot(this.transport, tabId, {
      fullPage: options.fullPage,
      ref: refEntry,
      redactPasswords: options.redactPasswords,
    });
  }

  async runProgram(
    tabId: number,
    steps: ProgramStep[],
    options: { timeoutMs?: number; maxSteps?: number } = {},
  ): Promise<ProgramResult> {
    await this.ensureAttached(tabId);
    return runPageProgram(this, tabId, steps, options);
  }
}
