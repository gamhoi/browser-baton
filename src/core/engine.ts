import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ConsoleEntry,
  ElementReadKind,
  ElementRef,
  EvalResult,
  MouseButton,
  NativeDialogInfo,
  NetworkEntryDetail,
  NetworkEntrySummary,
  ObservationResult,
  ObserveMode,
  ObserveTreeMode,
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
import {
  computeObservationDelta,
  observePageWithLines,
  probePageSignals,
  type ObservedSnapshotBaseline,
  type PageProbeResult,
} from './ax-observe.js';
import {
  capturePdf,
  captureScreenshot,
  type PdfCaptureOptions,
  type PdfCaptureResult,
} from './capture.js';
import type { CdpTransport } from './cdp.js';
import { selectNativeOption } from './closed-select.js';
import { TabDiagnosticsTracker } from './diagnostics.js';
import {
  clickAtPoint,
  dragPointerPath,
  fillElement,
  hoverAtPoint,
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

function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const extMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i.exec(header);
  if (extMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(extMatch[1].trim().replace(/^"(.*)"$/, '$1'));
      if (decoded) return path.basename(decoded);
    } catch {
      // fall through
    }
  }
  const basicMatch = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\r\n]+))/i.exec(header);
  const raw = basicMatch?.[1]?.replace(/\\(.)/g, '$1') ?? basicMatch?.[2];
  const cleaned = raw?.trim();
  return cleaned ? path.basename(cleaned) : undefined;
}

export class BrowserCoreEngine {
  readonly refs = new RefRegistry();
  readonly lifecycle: TabLifecycleTracker;
  readonly diagnostics: TabDiagnosticsTracker;
  private readonly lastPointerByTab = new Map<number, Point>();
  private readonly lastObservedByTab = new Map<number, ObservedSnapshotBaseline>();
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
    this.diagnostics = new TabDiagnosticsTracker(transport);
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
      } else if (ev.method === 'Page.frameNavigated' && !ev.sessionId) {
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
      for (const [approvalId, waiter] of this.approvalWaiters.entries()) {
        if (waiter.tabId === tabId) {
          this.approvalWaiters.delete(approvalId);
          waiter.resolve(false);
        }
      }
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
    this.diagnostics.clearTab(tabId);
    this.lastPointerByTab.delete(tabId);
    this.lastObservedByTab.delete(tabId);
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
    options: { observe?: ObserveMode } = {},
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('navigate', tabId);
    }
    return this.withInputBracket(tabId, 'Navigating…', async () => {
      const before = this.lifecycle.snapshotState(tabId);
      const diagWatermark = this.diagnostics.snapshotWatermark(tabId);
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
      const observeMode = options.observe ?? 'interactive';
      const observation = await this.observeAfterAction(tabId, observeMode);
      const currentUrl =
        observation?.url ?? (await this.probeSignals(tabId)).url;
      const diagnosticAlert = this.diagnostics.getAlertsSince(tabId, diagWatermark);
      return {
        kind: 'finished',
        action: 'navigate',
        tabId,
        changed: true,
        observedValue: currentUrl,
        transition: settled.transition,
        readiness: settled.readiness,
        ...(diagnosticAlert ? { diagnosticAlert } : {}),
        ...(observation ? { observation } : {}),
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

  async probeSignals(tabId: number): Promise<PageProbeResult> {
    await this.ensureAttached(tabId);
    const probe = await probePageSignals(this.transport, tabId);
    const nativeDialog = this.activeNativeDialogByTab.get(tabId);
    if (nativeDialog && !probe.signals.some((s) => s.kind === 'nativeDialog')) {
      const desc = [nativeDialog.type, nativeDialog.title, nativeDialog.subtitle]
        .filter((v): v is string => Boolean(v && v.trim()))
        .join(': ');
      probe.signals.push({
        kind: 'nativeDialog',
        detail:
          desc ||
          'Chrome native dialog active; ask the user to handle it and call browser_wait_for_resume.',
      });
    }
    return probe;
  }

  async observeAfterAction(
    tabId: number,
    mode: ObserveMode,
  ): Promise<ObservationResult | undefined> {
    if (mode === 'none') return undefined;
    return this.observe(tabId, { mode, includeScreenshot: false });
  }

  async observe(
    tabId: number,
    options: {
      includeScreenshot?: boolean;
      fullPage?: boolean;
      maxDepth?: number;
      maxLines?: number;
      maxChars?: number;
      offsetLines?: number;
      mode?: 'interactive' | 'full' | 'delta';
      query?: string;
      scopeRef?: ElementRef;
      screenshotFormat?: 'jpeg' | 'png';
      quality?: number;
      maxDimension?: number;
    } = {},
  ): Promise<ObservationResult> {
    await this.ensureAttached(tabId);
    const requestedMode = options.mode ?? 'interactive';
    const treeMode: ObserveTreeMode = requestedMode === 'full' ? 'full' : 'interactive';
    const navSeq = this.getNavSeq(tabId);
    const hasFilter = Boolean(options.query?.trim() || options.scopeRef);

    const { obs, lines } = await observePageWithLines(this.transport, this.refs, tabId, {
      maxDepth: options.maxDepth,
      maxLines: options.maxLines,
      maxChars: options.maxChars,
      offsetLines: options.offsetLines,
      navSeq,
      mode: treeMode,
      query: options.query,
      scopeRef: options.scopeRef,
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

    let finalObs: ObservationResult = obs;
    if (requestedMode === 'delta' && !hasFilter) {
      const prev = this.lastObservedByTab.get(tabId);
      finalObs = computeObservationDelta(prev, { obs, navSeq, lines });
    }

    if (!hasFilter) {
      this.lastObservedByTab.set(tabId, {
        url: obs.url,
        navSeq,
        scrollY: obs.viewport.scrollY,
        pixelWidth: obs.viewport.pixelWidth,
        pixelHeight: obs.viewport.pixelHeight,
        lines,
      });
    }

    if (options.includeScreenshot) {
      const fmt = options.screenshotFormat ?? 'jpeg';
      const shot = await captureScreenshot(this.transport, tabId, {
        fullPage: options.fullPage,
        redactPasswords: true,
        format: fmt,
        quality: options.quality ?? 80,
        maxDimension: options.maxDimension ?? (fmt === 'jpeg' ? 1568 : undefined),
      });
      finalObs.screenshotBase64 = shot.base64;
      finalObs.screenshotMimeType = shot.mimeType;
      finalObs.redactionsPresent = shot.redactionsPresent;
    }
    return finalObs;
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
                  'checked' in active ? (active.checked ? '1' : '0') : '',
                  active.getAttribute?.('aria-checked') || '',
                  active.getAttribute?.('aria-pressed') || '',
                  active.getAttribute?.('aria-selected') || '',
                  active.getAttribute?.('aria-expanded') || '',
                  (active.textContent || '').trim().slice(0, 40),
                ].join(':')
              : '';
            const openDialogs = document.querySelectorAll('dialog[open], [role="dialog"]').length;
            const toggledCount = document.querySelectorAll(
              'input:checked, [aria-checked="true"], [aria-pressed="true"], [aria-selected="true"], [aria-expanded="true"]',
            ).length;
            const nodeCount = document.querySelectorAll('*').length;
            const textLen = document.body ? (document.body.innerText || '').length : 0;
            return {
              __batonClickState: true,
              sig: [
                location.href,
                activeDesc,
                toggledCount,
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
      holdMs?: number;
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
        holdMs: options.holdMs,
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

  async hover(
    tabId: number,
    options: {
      ref?: ElementRef;
      x?: number;
      y?: number;
      motionProfile?: PointerMotionProfile;
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('hover', tabId);
    }

    return this.withInputBracket(tabId, 'Hovering…', async () => {
      let targetPoint: Point | undefined;
      let targetSessionId: string | undefined;

      if (options.ref) {
        const entry = this.refs.resolve(tabId, options.ref);
        if (!entry) {
          return {
            kind: 'staleRef',
            action: 'hover',
            tabId,
            message: `Unknown or stale element ref "${options.ref}". Run browser_observe to refresh refs.`,
          };
        }
        targetSessionId = entry.sessionId;
        const resolved = await resolveActionablePoint(this.transport, tabId, entry, {
          allowDisabled: true,
          allowLabelFallback: false,
        });
        if (!resolved.actionable || resolved.x === undefined || resolved.y === undefined) {
          if (resolved.obscuredBy) {
            return {
              kind: 'obscuredBy',
              action: 'hover',
              tabId,
              obscuredBy: resolved.obscuredBy,
              reason: resolved.reason,
              message: `Element ${options.ref} is obscured by <${resolved.obscuredBy.tag}>.`,
            };
          }
          return {
            kind: 'actionRefused',
            action: 'hover',
            tabId,
            reason: resolved.reason ?? 'not_actionable',
            message: `Element ${options.ref} is not actionable (${resolved.reason}).`,
          };
        }
        targetPoint = { x: resolved.x, y: resolved.y };
      } else if (options.x !== undefined && options.y !== undefined) {
        targetPoint = { x: options.x, y: options.y };
      } else {
        return {
          kind: 'actionRefused',
          action: 'hover',
          tabId,
          reason: 'missing_target',
          message: 'Provide either ref or (x, y) coordinates.',
        };
      }

      const from = this.lastPointerByTab.get(tabId) ?? {
        x: Math.max(0, targetPoint.x - 100),
        y: Math.max(0, targetPoint.y - 60),
      };
      const landed = await hoverAtPoint(this.transport, tabId, targetPoint, from, {
        motionProfile: options.motionProfile,
        sessionId: targetSessionId,
      });
      this.lastPointerByTab.set(tabId, landed);

      await sleep(120);
      const observation = options.observeAfter
        ? await this.observe(tabId, { includeScreenshot: false })
        : undefined;

      return {
        kind: 'finished',
        action: 'hover',
        tabId,
        changed: true,
        observedValue: `${landed.x},${landed.y}`,
        observation,
      };
    });
  }

  async drag(
    tabId: number,
    options: {
      fromRef?: ElementRef;
      toRef?: ElementRef;
      fromX?: number;
      fromY?: number;
      toX?: number;
      toY?: number;
      points?: Point[];
      button?: MouseButton;
      motionProfile?: PointerMotionProfile;
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('drag', tabId);
    }

    return this.withInputBracket(tabId, 'Dragging…', async () => {
      let waypoints: Point[] = [];
      let targetSessionId: string | undefined;

      if (options.points && options.points.length >= 2) {
        waypoints = options.points.map((p) => ({ x: p.x, y: p.y }));
      } else {
        let startPt: Point | undefined;
        let endPt: Point | undefined;

        if (options.fromRef) {
          const entry = this.refs.resolve(tabId, options.fromRef);
          if (!entry) {
            return {
              kind: 'staleRef',
              action: 'drag',
              tabId,
              message: `Unknown or stale fromRef "${options.fromRef}". Run browser_observe to refresh refs.`,
            };
          }
          targetSessionId = entry.sessionId;
          const resolved = await resolveActionablePoint(this.transport, tabId, entry);
          if (!resolved.actionable || resolved.x === undefined || resolved.y === undefined) {
            return {
              kind: 'actionRefused',
              action: 'drag',
              tabId,
              reason: resolved.reason ?? 'not_actionable',
              message: `Source element ${options.fromRef} is not actionable (${resolved.reason}).`,
            };
          }
          startPt = { x: resolved.x, y: resolved.y };
        } else if (options.fromX !== undefined && options.fromY !== undefined) {
          startPt = { x: options.fromX, y: options.fromY };
        }

        if (options.toRef) {
          const entry = this.refs.resolve(tabId, options.toRef);
          if (!entry) {
            return {
              kind: 'staleRef',
              action: 'drag',
              tabId,
              message: `Unknown or stale toRef "${options.toRef}". Run browser_observe to refresh refs.`,
            };
          }
          targetSessionId = targetSessionId ?? entry.sessionId;
          const resolved = await resolveActionablePoint(this.transport, tabId, entry);
          if (!resolved.actionable || resolved.x === undefined || resolved.y === undefined) {
            return {
              kind: 'actionRefused',
              action: 'drag',
              tabId,
              reason: resolved.reason ?? 'not_actionable',
              message: `Target element ${options.toRef} is not actionable (${resolved.reason}).`,
            };
          }
          endPt = { x: resolved.x, y: resolved.y };
        } else if (options.toX !== undefined && options.toY !== undefined) {
          endPt = { x: options.toX, y: options.toY };
        }

        if (!startPt || !endPt) {
          return {
            kind: 'actionRefused',
            action: 'drag',
            tabId,
            reason: 'missing_target',
            message:
              'Provide either points (>=2 coordinates) or start (fromRef / fromX,fromY) and end (toRef / toX,toY).',
          };
        }
        waypoints = [startPt, endPt];
      }

      const from = this.lastPointerByTab.get(tabId) ?? {
        x: Math.max(0, waypoints[0].x - 80),
        y: Math.max(0, waypoints[0].y - 60),
      };
      const landed = await dragPointerPath(this.transport, tabId, waypoints, from, {
        button: options.button,
        motionProfile: options.motionProfile,
        sessionId: targetSessionId,
      });
      this.lastPointerByTab.set(tabId, landed);

      await sleep(120);
      const observation = options.observeAfter
        ? await this.observe(tabId, { includeScreenshot: false })
        : undefined;

      return {
        kind: 'finished',
        action: 'drag',
        tabId,
        changed: true,
        observedValue: `${waypoints[0].x},${waypoints[0].y}->${landed.x},${landed.y}`,
        observation,
      };
    });
  }

  async fill(
    tabId: number,
    options: {
      ref?: ElementRef;
      x?: number;
      y?: number;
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
      if (!options.ref) {
        if (options.x !== undefined && options.y !== undefined) {
          const targetPoint = { x: options.x, y: options.y };
          const from = this.lastPointerByTab.get(tabId) ?? {
            x: Math.max(0, targetPoint.x - 100),
            y: Math.max(0, targetPoint.y - 60),
          };
          const landed = await clickAtPoint(this.transport, tabId, targetPoint, from, {
            motionProfile: 'subtle',
          });
          this.lastPointerByTab.set(tabId, landed);
          await sleep(60);
        }

        const readActiveElementValue = async (): Promise<{
          hasValue: boolean;
          value?: string;
        }> => {
          const res = await this.transport
            .send<{ result?: { value?: { hasValue?: boolean; value?: string } } }>(
              tabId,
              'Runtime.evaluate',
              {
                expression: `(() => {
                  let el = document.activeElement;
                  while (el && el.shadowRoot && el.shadowRoot.activeElement) {
                    el = el.shadowRoot.activeElement;
                  }
                  if (!el) return { hasValue: false };
                  const tag = el.nodeType === 1 ? String(el.tagName || '').toLowerCase() : '';
                  if (tag === 'input' || tag === 'textarea') {
                    return { hasValue: true, value: String(el.value ?? '') };
                  }
                  if (el.isContentEditable) {
                    return { hasValue: true, value: String(el.textContent ?? '') };
                  }
                  return { hasValue: false };
                })()`,
                returnByValue: true,
              },
            )
            .catch(() => undefined);
          return {
            hasValue: Boolean(res?.result?.value?.hasValue),
            value: res?.result?.value?.value,
          };
        };

        const beforeRead = await readActiveElementValue();

        if (options.clear ?? true) {
          await this.transport
            .send(tabId, 'Runtime.evaluate', {
              expression: `(() => {
                let el = document.activeElement;
                while (el && el.shadowRoot && el.shadowRoot.activeElement) {
                  el = el.shadowRoot.activeElement;
                }
                if (!el) return false;
                const tag = el.nodeType === 1 ? String(el.tagName || '').toLowerCase() : '';
                if ((tag === 'input' || tag === 'textarea') && typeof el.select === 'function') {
                  el.select();
                  return true;
                }
                if (el.isContentEditable && el.ownerDocument) {
                  const sel = el.ownerDocument.getSelection();
                  if (sel) {
                    if (typeof sel.setBaseAndExtent === 'function') {
                      try {
                        sel.setBaseAndExtent(el, 0, el, el.childNodes ? el.childNodes.length : 0);
                        return true;
                      } catch {}
                    }
                    if (typeof el.ownerDocument.execCommand === 'function') {
                      try {
                        return el.ownerDocument.execCommand('selectAll', false);
                      } catch {}
                    }
                  }
                }
                return false;
              })()`,
              returnByValue: true,
            })
            .catch(() => {});
          await pressKeyChord(
            this.transport,
            tabId,
            process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
            { commands: ['selectAll'] },
          );
          await pressKeyChord(this.transport, tabId, 'Backspace');
        }

        const before = this.lifecycle.snapshotState(tabId);
        if (options.typingMode === 'human') {
          for (const ch of options.value) {
            await this.transport.send(tabId, 'Input.insertText', { text: ch });
            await sleep(25 + Math.floor(Math.random() * 25));
          }
        } else {
          await this.transport.send(tabId, 'Input.insertText', { text: options.value });
        }

        const afterRead = await readActiveElementValue();

        if (options.submit) {
          await pressKeyChord(this.transport, tabId, 'Enter');
        }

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
          changed:
            beforeRead.hasValue && afterRead.hasValue
              ? afterRead.value !== beforeRead.value
              : true,
          observedValue: afterRead.hasValue ? afterRead.value : options.value,
          transition: settled.transition,
          readiness: settled.readiness,
          observation,
        };
      }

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

      if (res.refusedReason) {
        return {
          kind: 'actionRefused',
          action: 'fill',
          tabId,
          reason: res.refusedReason,
          message: `Element ${options.ref} is not editable (${res.refusedReason}).`,
        };
      }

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

      const resolved = await resolveActionablePoint(this.transport, tabId, entry, {
        allowLabelFallback: false,
      });
      if (!resolved.actionable) {
        if (resolved.obscuredBy) {
          return {
            kind: 'obscuredBy',
            action: 'select',
            tabId,
            obscuredBy: resolved.obscuredBy,
            reason: resolved.reason,
            message: `Element ${options.ref} is obscured by <${resolved.obscuredBy.tag}>.`,
          };
        }
        return {
          kind: 'actionRefused',
          action: 'select',
          tabId,
          reason: resolved.reason ?? 'not_actionable',
          message: `Element ${options.ref} is not actionable (${resolved.reason}).`,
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
      let targetSessionId: string | undefined;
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
        targetSessionId = entry.sessionId;
        await this.transport.send(
          tabId,
          'DOM.focus',
          { backendNodeId: entry.backendNodeId },
          entry.sessionId,
        );
      }

      const before = this.lifecycle.snapshotState(tabId);
      await pressKeyChord(this.transport, tabId, options.key, {
        sessionId: targetSessionId,
      });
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
      edge?: 'top' | 'bottom';
      ref?: ElementRef;
      x?: number;
      y?: number;
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('scroll', tabId);
    }
    return this.withInputBracket(tabId, 'Scrolling…', async () => {
      let moved = true;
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
        const scrollRes = await scrollView(this.transport, tabId, {
          direction: options.direction,
          pixels: options.pixels,
          edge: options.edge,
          x: options.x,
          y: options.y,
        });
        moved = scrollRes.moved;
      }

      await sleep(140);
      const observation = options.observeAfter
        ? await this.observe(tabId, { includeScreenshot: false })
        : undefined;

      return {
        kind: 'finished',
        action: 'scroll',
        tabId,
        changed: moved,
        observation,
      };
    });
  }

  async read(
    tabId: number,
    options: {
      ref?: ElementRef;
      kind?: ElementReadKind;
      attribute?: string;
      maxChars?: number;
    } = {},
  ): Promise<TypedReceipt> {
    await this.ensureAttached(tabId);
    const kind: ElementReadKind = options.kind ?? 'text';
    const maxChars = Math.max(1, options.maxChars ?? 20_000);

    let rawValue = '';
    if (!options.ref) {
      const expr =
        kind === 'html'
          ? `(() => {
              if (!document.documentElement) return '';
              try {
                const clone = document.documentElement.cloneNode(true);
                for (const inp of clone.querySelectorAll('input[type="password" i]')) {
                  if (inp.hasAttribute('value')) inp.setAttribute('value', '[redacted]');
                }
                return clone.outerHTML || '';
              } catch {
                return document.documentElement.outerHTML || '';
              }
            })()`
          : 'document.body ? document.body.innerText : ""';
      const res = await this.transport.send<{ result?: { value?: unknown } }>(
        tabId,
        'Runtime.evaluate',
        { expression: expr, returnByValue: true },
      );
      rawValue = typeof res?.result?.value === 'string' ? res.result.value : '';
    } else {
      const entry = this.refs.resolve(tabId, options.ref);
      if (!entry) {
        return {
          kind: 'staleRef',
          action: 'read',
          tabId,
          message: `Unknown or stale element ref "${options.ref}". Run browser_observe first.`,
        };
      }
      const objectId = await resolveElementObjectId(this.transport, tabId, entry);
      if (!objectId) {
        return {
          kind: 'actionRefused',
          action: 'read',
          tabId,
          reason: 'element_detached',
          message: `Element ${options.ref} is detached.`,
        };
      }
      const res = await this.transport.send<{ result?: { value?: unknown } }>(
        tabId,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: `function(readKind, attrName) {
            const tag = String(this.tagName || '').toLowerCase();
            if (readKind === 'html') {
              try {
                const clone = this.cloneNode(true);
                if (tag === 'input' && String(clone.type || '').toLowerCase() === 'password' && clone.hasAttribute('value')) {
                  clone.setAttribute('value', '[redacted]');
                }
                if (clone.querySelectorAll) {
                  for (const inp of clone.querySelectorAll('input[type="password" i]')) {
                    if (inp.hasAttribute('value')) inp.setAttribute('value', '[redacted]');
                  }
                }
                return String(clone.outerHTML ?? '');
              } catch {
                return String(this.outerHTML ?? '');
              }
            }
            if (readKind === 'value') {
              let sec = '';
              try {
                sec = getComputedStyle(this).getPropertyValue('-webkit-text-security');
              } catch {}
              if (
                (tag === 'input' && String(this.type || '').toLowerCase() === 'password') ||
                (sec && sec !== 'none')
              ) {
                return '[redacted]';
              }
              if (tag === 'select' && this.multiple && this.selectedOptions) {
                return Array.from(this.selectedOptions).map((o) => String(o.value ?? '')).join(', ');
              }
              if ('value' in this) return String(this.value ?? '');
              if (this.isContentEditable) return String(this.innerText ?? '');
              return '';
            }
            if (readKind === 'checked') {
              const type = String(this.type || '').toLowerCase();
              const isNativeCheck = tag === 'input' && (type === 'checkbox' || type === 'radio');
              if (isNativeCheck) return Boolean(this.checked) ? 'true' : 'false';
              const ariaChecked = this.getAttribute && this.getAttribute('aria-checked');
              const ariaPressed = this.getAttribute && this.getAttribute('aria-pressed');
              return ariaChecked === 'true' || ariaPressed === 'true' ? 'true' : 'false';
            }
            if (readKind === 'attribute') {
              if (!attrName || !this.getAttribute) return '';
              if (String(attrName).toLowerCase() === 'value') {
                let sec = '';
                try {
                  sec = getComputedStyle(this).getPropertyValue('-webkit-text-security');
                } catch {}
                if (
                  (tag === 'input' && String(this.type || '').toLowerCase() === 'password') ||
                  (sec && sec !== 'none')
                ) {
                  return '[redacted]';
                }
              }
              const val = this.getAttribute(attrName);
              return val === null ? '' : String(val);
            }
            return String(this.innerText ?? this.textContent ?? '');
          }`,
          arguments: [{ value: kind }, { value: options.attribute ?? '' }],
          returnByValue: true,
        },
        entry.sessionId,
      );
      rawValue = res?.result?.value === undefined || res?.result?.value === null
        ? ''
        : String(res.result.value);
    }

    const truncated = rawValue.length > maxChars;
    const observedValue = truncated ? rawValue.slice(0, maxChars) : rawValue;

    return {
      kind: 'finished',
      action: 'read',
      tabId,
      observedValue,
      truncated,
    };
  }

  async check(
    tabId: number,
    options: {
      ref: ElementRef;
      checked: boolean;
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('check', tabId);
    }

    return this.withInputBracket(
      tabId,
      options.checked ? 'Checking…' : 'Unchecking…',
      async () => {
        const entry = this.refs.resolve(tabId, options.ref);
        if (!entry) {
          return {
            kind: 'staleRef',
            action: 'check',
            tabId,
            message: `Unknown or stale element ref "${options.ref}". Run browser_observe first.`,
          };
        }

        const objectId = await resolveElementObjectId(this.transport, tabId, entry);
        if (!objectId) {
          return {
            kind: 'actionRefused',
            action: 'check',
            tabId,
            reason: 'element_detached',
            message: `Element ${options.ref} is detached.`,
          };
        }

        const probeFn = `function() {
          const role = (this.getAttribute && this.getAttribute('role')) || '';
          const lowerRole = String(role).toLowerCase();
          const hasAriaChecked = Boolean(this.hasAttribute && this.hasAttribute('aria-checked'));
          const tag = String(this.tagName || '').toLowerCase();
          const type = String(this.type || '').toLowerCase();
          const isNative = tag === 'input' && (type === 'checkbox' || type === 'radio');
          const matchesDisabled = Boolean(this.matches && this.matches(':disabled'));
          if (isNative) {
            return {
              checkable: true,
              checked: Boolean(this.checked),
              disabled: Boolean(this.disabled) || matchesDisabled,
            };
          }
          const checkableRoles = [
            'checkbox',
            'switch',
            'menuitemcheckbox',
            'radio',
            'menuitemradio',
          ];
          if (hasAriaChecked || checkableRoles.includes(lowerRole)) {
            const ariaVal = this.getAttribute ? this.getAttribute('aria-checked') : null;
            const checked = ariaVal === 'true' ? true : ariaVal === 'false' ? false : null;
            return {
              checkable: true,
              checked,
              disabled:
                (this.getAttribute && this.getAttribute('aria-disabled')) === 'true' ||
                Boolean(this.disabled) ||
                matchesDisabled,
            };
          }
          return { checkable: false, checked: false, disabled: false };
        }`;

        const probeRes = await this.transport.send<{
          result?: {
            value?: { checkable: boolean; checked: boolean | null; disabled: boolean };
          };
        }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration: probeFn,
            returnByValue: true,
          },
          entry.sessionId,
        );
        const probe = probeRes?.result?.value;

        if (!probe?.checkable) {
          return {
            kind: 'actionRefused',
            action: 'check',
            tabId,
            reason: 'not_checkable',
            message: `Element ${options.ref} is not a checkbox, radio, switch, or aria-checked control.`,
          };
        }
        if (probe.disabled) {
          return {
            kind: 'actionRefused',
            action: 'check',
            tabId,
            reason: 'element_disabled',
            message: `Element ${options.ref} is disabled.`,
          };
        }

        if (probe.checked === options.checked) {
          const observation = options.observeAfter
            ? await this.observe(tabId, { includeScreenshot: false })
            : undefined;
          return {
            kind: 'finished',
            action: 'check',
            tabId,
            changed: false,
            alreadyApplied: true,
            observedValue: String(probe.checked),
            observation,
          };
        }

        let afterChecked = probe.checked;
        for (let attempt = 0; attempt < 2; attempt++) {
          const resolved = await resolveActionablePoint(this.transport, tabId, entry);
          if (!resolved.actionable || resolved.x === undefined || resolved.y === undefined) {
            if (resolved.obscuredBy) {
              return {
                kind: 'obscuredBy',
                action: 'check',
                tabId,
                obscuredBy: resolved.obscuredBy,
                reason: resolved.reason,
                message: `Element ${options.ref} is obscured by <${resolved.obscuredBy.tag}>.`,
              };
            }
            return {
              kind: 'actionRefused',
              action: 'check',
              tabId,
              reason: resolved.reason ?? 'not_actionable',
              message: `Element ${options.ref} is not actionable (${resolved.reason}).`,
            };
          }

          const before = this.lifecycle.snapshotState(tabId);
          const targetPoint = { x: resolved.x, y: resolved.y };
          const from = this.lastPointerByTab.get(tabId) ?? {
            x: Math.max(0, targetPoint.x - 100),
            y: Math.max(0, targetPoint.y - 60),
          };
          const landed = await clickAtPoint(this.transport, tabId, targetPoint, from, {
            motionProfile: 'subtle',
            sessionId: entry.sessionId,
          });
          this.lastPointerByTab.set(tabId, landed);

          await this.lifecycle.waitForSettlement(tabId, before, {
            timeoutMs: 2500,
            minWaitMs: 80,
          });

          const afterObjectId = await resolveElementObjectId(this.transport, tabId, entry);
          if (afterObjectId) {
            const afterRes = await this.transport
              .send<{
                result?: {
                  value?: { checkable: boolean; checked: boolean | null; disabled: boolean };
                };
              }>(
                tabId,
                'Runtime.callFunctionOn',
                {
                  objectId: afterObjectId,
                  functionDeclaration: probeFn,
                  returnByValue: true,
                },
                entry.sessionId,
              )
              .catch(() => undefined);
            if (afterRes?.result?.value?.checkable) {
              afterChecked = afterRes.result.value.checked;
            }
          }
          if (afterChecked === options.checked) {
            break;
          }
        }

        if (afterChecked !== options.checked) {
          return {
            kind: 'actionRefused',
            action: 'check',
            tabId,
            reason: 'toggle_failed',
            observedValue: String(afterChecked),
            message: `Element ${options.ref} did not reach checked=${options.checked} after two attempts (current=${afterChecked}).`,
          };
        }

        const observation = options.observeAfter
          ? await this.observe(tabId, { includeScreenshot: false })
          : undefined;

        return {
          kind: 'finished',
          action: 'check',
          tabId,
          changed: afterChecked !== probe.checked,
          alreadyApplied: false,
          observedValue: String(afterChecked),
          observation,
        };
      },
    );
  }

  async download(
    tabId: number,
    options: {
      ref?: ElementRef;
      x?: number;
      y?: number;
      timeoutMs?: number;
      observeAfter?: boolean;
    },
  ): Promise<{
    receipt: TypedReceipt;
    base64?: string;
    suggestedFilename?: string;
    url?: string;
  }> {
    if (this.userPausedTabs.has(tabId)) {
      return { receipt: this.pausedReceipt('download', tabId) };
    }

    const timeoutMs = options.timeoutMs ?? 15_000;

    return this.withInputBracket(tabId, 'Downloading…', async () => {
      let targetPoint: Point | undefined;
      let targetSessionId: string | undefined;

      if (options.ref) {
        const entry = this.refs.resolve(tabId, options.ref);
        if (!entry) {
          return {
            receipt: {
              kind: 'staleRef',
              action: 'download',
              tabId,
              message: `Unknown or stale element ref "${options.ref}". Run browser_observe first.`,
            },
          };
        }
        targetSessionId = entry.sessionId;
        const resolved = await resolveActionablePoint(this.transport, tabId, entry);
        if (!resolved.actionable || resolved.x === undefined || resolved.y === undefined) {
          if (resolved.obscuredBy) {
            return {
              receipt: {
                kind: 'obscuredBy',
                action: 'download',
                tabId,
                obscuredBy: resolved.obscuredBy,
                reason: resolved.reason,
                message: `Element ${options.ref} is obscured by <${resolved.obscuredBy.tag}>.`,
              },
            };
          }
          return {
            receipt: {
              kind: 'actionRefused',
              action: 'download',
              tabId,
              reason: resolved.reason ?? 'not_actionable',
              message: `Element ${options.ref} is not actionable (${resolved.reason}).`,
            },
          };
        }
        targetPoint = { x: resolved.x, y: resolved.y };
      } else if (options.x !== undefined && options.y !== undefined) {
        targetPoint = { x: options.x, y: options.y };
      } else {
        return {
          receipt: {
            kind: 'actionRefused',
            action: 'download',
            tabId,
            reason: 'missing_target',
            message: 'Provide either ref or (x, y) coordinates.',
          },
        };
      }

      const initialTabs = await this.listTabs().catch(() => [] as TabInfo[]);
      const existingTabIds = new Set(initialTabs.map((t) => t.tabId));
      const followedTabIds = new Set<number>([tabId]);
      const openedPopupTabIds = new Set<number>();
      const fetchEnabledTargets = new Map<string, { tabId: number; sessionId?: string }>();

      const enableFetchOnTab = async (tId: number, sessionId?: string) => {
        const key = `${tId}:${sessionId ?? ''}`;
        if (fetchEnabledTargets.has(key)) return;
        fetchEnabledTargets.set(key, { tabId: tId, sessionId });
        await this.transport
          .send(
            tId,
            'Fetch.enable',
            { patterns: [{ urlPattern: '*', requestStage: 'Response' }] },
            sessionId,
          )
          .catch(() => {});
      };

      let dlEvent: { tabId: number; url?: string; suggestedFilename?: string } | null = null;
      let fetchCaptured: { url?: string; suggestedFilename?: string; base64?: string } | null = null;
      let fetchCapturePromise: Promise<void> | null = null;
      let windowOpenUrl: string | undefined;
      let windowOpenAt: number | undefined;
      let formSubmitted = false;
      const unsubscribe = this.transport.onEvent((ev) => {
        if (followedTabIds.has(ev.tabId) && ev.method === 'Fetch.requestPaused') {
          const p = (ev.params ?? {}) as {
            requestId?: string;
            request?: { url?: string };
            responseStatusCode?: number;
            responseHeaders?: Array<{ name?: string; value?: string }>;
          };
          const requestId = p.requestId;
          if (!requestId) return;
          const status = p.responseStatusCode ?? 0;
          const cdHeader = p.responseHeaders?.find(
            (h) => String(h.name ?? '').toLowerCase() === 'content-disposition',
          )?.value;
          const isAttachment =
            typeof cdHeader === 'string' &&
            /\battachment\b/i.test(cdHeader) &&
            status >= 200 &&
            status < 300;
          if (isAttachment && !fetchCaptured && !fetchCapturePromise) {
            fetchCapturePromise = (async () => {
              let handle: string | undefined;
              try {
                const streamRes = await this.transport.send<{ stream?: string }>(
                  ev.tabId,
                  'Fetch.takeResponseBodyAsStream',
                  { requestId },
                  ev.sessionId,
                );
                handle = streamRes?.stream;
                if (handle) {
                  const chunks: Buffer[] = [];
                  let totalBytes = 0;
                  const maxBytes = 50 * 1024 * 1024;
                  let eof = false;
                  while (!eof && totalBytes < maxBytes) {
                    const part = await this.transport.send<{
                      data?: string;
                      base64Encoded?: boolean;
                      eof?: boolean;
                    }>(
                      ev.tabId,
                      'IO.read',
                      { handle, size: 1024 * 1024 },
                      ev.sessionId,
                    );
                    if (part?.data) {
                      const buf = Buffer.from(
                        part.data,
                        part.base64Encoded ? 'base64' : 'utf8',
                      );
                      chunks.push(buf);
                      totalBytes += buf.byteLength;
                    }
                    eof = Boolean(part?.eof);
                  }
                  fetchCaptured = {
                    url: p.request?.url,
                    suggestedFilename: parseContentDispositionFilename(cdHeader ?? null),
                    base64: Buffer.concat(chunks).toString('base64'),
                  };
                  await this.transport
                    .send(
                      ev.tabId,
                      'Fetch.failRequest',
                      { requestId, errorReason: 'Aborted' },
                      ev.sessionId,
                    )
                    .catch(() =>
                      this.transport
                        .send(ev.tabId, 'Fetch.continueResponse', { requestId }, ev.sessionId)
                        .catch(() => {}),
                    );
                  return;
                }
              } catch {
                // fall through to continueResponse
              } finally {
                if (handle) {
                  await this.transport
                    .send(ev.tabId, 'IO.close', { handle }, ev.sessionId)
                    .catch(() => {});
                }
              }
              await this.transport
                .send(ev.tabId, 'Fetch.continueResponse', { requestId }, ev.sessionId)
                .catch(() => {});
            })();
            return;
          }
          void this.transport
            .send(ev.tabId, 'Fetch.continueResponse', { requestId }, ev.sessionId)
            .catch(() =>
              this.transport
                .send(ev.tabId, 'Fetch.continueRequest', { requestId }, ev.sessionId)
                .catch(() => {}),
            );
          return;
        }
        if (followedTabIds.has(ev.tabId) && ev.method === 'Page.downloadWillBegin') {
          const p = ev.params as { url?: string; suggestedFilename?: string } | undefined;
          dlEvent = { tabId: ev.tabId, url: p?.url, suggestedFilename: p?.suggestedFilename };
        } else if (ev.tabId === tabId && ev.method === 'Page.windowOpen') {
          const p = ev.params as { url?: string } | undefined;
          if (typeof p?.url === 'string' && p.url) {
            windowOpenUrl = p.url;
            windowOpenAt = Date.now();
          }
        }
      });

      await enableFetchOnTab(tabId);
      if (targetSessionId) {
        await enableFetchOnTab(tabId, targetSessionId);
      }

      const installTtlMs = timeoutMs + 2000;
      await this.transport
        .send(
          tabId,
          'Runtime.evaluate',
          {
            expression: `(() => {
              delete window.__batonDlResult;
              delete window.__batonDlFormSubmitted;
              if (window.__batonDlCapture && typeof window.__batonDlCapture.cleanup === 'function') {
                window.__batonDlCapture.cleanup();
              }
              const toBase64 = (buf) => {
                const bytes = new Uint8Array(buf);
                let bin = '';
                const chunk = 0x8000;
                for (let i = 0; i < bytes.length; i += chunk) {
                  bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
                }
                return btoa(bin);
              };
              const decodeDataUrl = (url) => {
                const m = /^data:([^,]*),([^#]*)/i.exec(url);
                if (!m) return null;
                const head = m[1].trim();
                const body = m[2];
                const isBase64 = /;\\s*base64$/i.test(head);
                const percentDecoded = body.replace(/%([0-9a-f]{2})/gi, (_, hex) =>
                  String.fromCharCode(parseInt(hex, 16))
                );
                if (isBase64) return percentDecoded.replace(/\\s+/g, '');
                return btoa(percentDecoded);
              };
              const captureUrl = (url, filename) => {
                if (/^data:/i.test(url)) {
                  const base64 = decodeDataUrl(url);
                  if (base64 !== null) {
                    window.__batonDlResult = { url, suggestedFilename: filename, base64 };
                    return;
                  }
                }
                fetch(url)
                  .then((r) => r.arrayBuffer())
                  .then((buf) => {
                    window.__batonDlResult = {
                      url,
                      suggestedFilename: filename,
                      base64: toBase64(buf),
                    };
                  })
                  .catch((err) => {
                    window.__batonDlResult = {
                      url,
                      suggestedFilename: filename,
                      error: String(err),
                    };
                  });
              };
              const onClick = (ev) => {
                const path = ev.composedPath ? ev.composedPath() : [];
                const a =
                  path.find(
                    (node) =>
                      node &&
                      node.nodeType === 1 &&
                      String(node.tagName || '').toLowerCase() === 'a' &&
                      node.hasAttribute &&
                      node.hasAttribute('href'),
                  ) ||
                  (ev.target && ev.target.closest ? ev.target.closest('a[href]') : null);
                if (!a || !a.hasAttribute('download')) return;
                const href = a.href || a.getAttribute('href') || '';
                if (/^(blob|data):/i.test(href)) {
                  ev.preventDefault();
                  const filename = a.getAttribute('download') || 'download';
                  captureUrl(href, filename);
                }
              };
              const onNavigate = (ev) => {
                if (!ev || ev.downloadRequest == null) return;
                const url = ev.destination && ev.destination.url ? ev.destination.url : '';
                if (/^(blob|data):/i.test(url) && !window.__batonDlResult) {
                  captureUrl(url, ev.downloadRequest || 'download');
                }
              };
              const origRevokeObjectURL =
                typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function'
                  ? URL.revokeObjectURL.bind(URL)
                  : null;
              const deferredRevokes = [];
              if (origRevokeObjectURL) {
                URL.revokeObjectURL = (u) => {
                  if (typeof u === 'string' && /^blob:/i.test(u)) {
                    deferredRevokes.push(u);
                    return;
                  }
                  origRevokeObjectURL(u);
                };
              }
              const formRoots = [];
              const onFormData = () => {
                window.__batonDlFormSubmitted = true;
              };
              const attachFormListener = (root) => {
                if (!root || typeof root.addEventListener !== 'function') return;
                root.addEventListener('formdata', onFormData, true);
                formRoots.push(root);
              };
              attachFormListener(document);
              try {
                const queue = [document.documentElement || document];
                let seen = 0;
                while (queue.length > 0 && seen < 20000) {
                  const start = queue.shift();
                  if (!start) continue;
                  const walker = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT);
                  let node = start.nodeType === 1 ? start : walker.nextNode();
                  while (node && seen < 20000) {
                    seen += 1;
                    if (node.shadowRoot) {
                      attachFormListener(node.shadowRoot);
                      queue.push(node.shadowRoot);
                    }
                    node = walker.nextNode();
                  }
                }
              } catch {}
              const cleanup = () => {
                document.removeEventListener('click', onClick, true);
                globalThis.navigation?.removeEventListener('navigate', onNavigate);
                for (const root of formRoots.splice(0)) {
                  try {
                    root.removeEventListener('formdata', onFormData, true);
                  } catch {}
                }
                clearTimeout(timer);
                if (origRevokeObjectURL) {
                  URL.revokeObjectURL = origRevokeObjectURL;
                  for (const u of deferredRevokes.splice(0)) {
                    try {
                      origRevokeObjectURL(u);
                    } catch {}
                  }
                }
                delete window.__batonDlFormSubmitted;
                delete window.__batonDlCapture;
              };
              const timer = setTimeout(cleanup, ${installTtlMs});
              document.addEventListener('click', onClick, true);
              globalThis.navigation?.addEventListener('navigate', onNavigate);
              window.__batonDlCapture = { cleanup };
            })()`,
            returnByValue: true,
          },
          targetSessionId,
        )
        .catch(() => {});

      try {
        const from = this.lastPointerByTab.get(tabId) ?? {
          x: Math.max(0, targetPoint.x - 100),
          y: Math.max(0, targetPoint.y - 60),
        };
        const landed = await clickAtPoint(this.transport, tabId, targetPoint, from, {
          motionProfile: 'subtle',
          sessionId: targetSessionId,
        });
        this.lastPointerByTab.set(tabId, landed);

        const deadline = Date.now() + timeoutMs;
        let capturedResult: {
          url?: string;
          suggestedFilename?: string;
          base64?: string;
        } | null = null;
        let dlSourceTabId = tabId;
        let dlSourceSessionId = targetSessionId;

        const readDlResult = async (sourceTabId = tabId, sourceSessionId = targetSessionId) => {
          const poll = await this.transport
            .send<{
              result?: {
                value?: {
                  url?: string;
                  suggestedFilename?: string;
                  base64?: string;
                  error?: string;
                };
              };
            }>(
              sourceTabId,
              'Runtime.evaluate',
              {
                expression: 'window.__batonDlResult || null',
                returnByValue: true,
              },
              sourceSessionId,
            )
            .catch(() => undefined);
          return poll?.result?.value ?? null;
        };

        const readFormSubmitted = async () => {
          if (formSubmitted) return true;
          const poll = await this.transport
            .send<{ result?: { value?: boolean } }>(
              tabId,
              'Runtime.evaluate',
              {
                expression: 'Boolean(window.__batonDlFormSubmitted)',
                returnByValue: true,
              },
              targetSessionId,
            )
            .catch(() => undefined);
          if (poll?.result?.value) {
            formSubmitted = true;
          }
          return formSubmitted;
        };

        while (Date.now() < deadline) {
          if (fetchCapturePromise) {
            await fetchCapturePromise;
            fetchCapturePromise = null;
          }
          if (fetchCaptured) {
            capturedResult = fetchCaptured;
            break;
          }
          if (dlEvent) {
            const evSnapshot = dlEvent as {
              tabId: number;
              url?: string;
              suggestedFilename?: string;
            };
            dlSourceTabId = evSnapshot.tabId;
            dlSourceSessionId = evSnapshot.tabId === tabId ? targetSessionId : undefined;
            let inlineResult: {
              url?: string;
              suggestedFilename?: string;
              base64?: string;
              error?: string;
            } | null = null;
            if (/^blob:/i.test(evSnapshot.url ?? '')) {
              const waitUntil = Date.now() + Math.min(1500, Math.max(0, deadline - Date.now()));
              do {
                const candidate = await readDlResult(dlSourceTabId, dlSourceSessionId);
                if (candidate) {
                  inlineResult = candidate;
                  break;
                }
                if (Date.now() >= waitUntil) break;
                await sleep(40);
              } while (Date.now() < waitUntil);
            }
            capturedResult = {
              url: inlineResult?.url ?? evSnapshot.url,
              suggestedFilename:
                inlineResult?.suggestedFilename ?? evSnapshot.suggestedFilename,
              base64: inlineResult?.base64,
            };
            break;
          }
          const inlineResult = await readDlResult();
          if (inlineResult) {
            capturedResult = {
              url: inlineResult.url,
              suggestedFilename: inlineResult.suggestedFilename,
              base64: inlineResult.base64,
            };
            break;
          }
          const shouldFollowNewTabs = windowOpenUrl !== undefined || (await readFormSubmitted());
          if (shouldFollowNewTabs) {
            const currentTabs = await this.listTabs().catch(() => [] as TabInfo[]);
            for (const t of currentTabs) {
              if (!existingTabIds.has(t.tabId)) {
                openedPopupTabIds.add(t.tabId);
                if (!followedTabIds.has(t.tabId)) {
                  followedTabIds.add(t.tabId);
                  await this.ensureAttached(t.tabId).catch(() => {});
                  await enableFetchOnTab(t.tabId);
                }
              }
            }
            if (
              windowOpenUrl &&
              windowOpenAt !== undefined &&
              Date.now() - windowOpenAt >= 800 &&
              /^(https?:|data:|blob:)/i.test(windowOpenUrl)
            ) {
              capturedResult = { url: windowOpenUrl };
              break;
            }
          }
          await sleep(100);
        }

        if (!capturedResult) {
          return {
            receipt: {
              kind: 'failed',
              action: 'download',
              tabId,
              reason: 'no_download',
              message: `No download started within ${timeoutMs}ms.`,
            },
          };
        }

        let base64 = capturedResult.base64;
        const url = capturedResult.url;
        let suggestedFilename = capturedResult.suggestedFilename;

        if (base64 === undefined && url) {
          if (url.startsWith('data:')) {
            const commaIdx = url.indexOf(',');
            if (commaIdx !== -1) {
              const meta = url.slice(0, commaIdx);
              const rawBody = url.slice(commaIdx + 1);
              const hashIdx = rawBody.indexOf('#');
              const body = hashIdx === -1 ? rawBody : rawBody.slice(0, hashIdx);
              const percentDecoded = body.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
                String.fromCharCode(parseInt(hex, 16)),
              );
              base64 = /;\s*base64$/i.test(meta.trim())
                ? percentDecoded.replace(/\s+/g, '')
                : Buffer.from(percentDecoded, 'latin1').toString('base64');
            }
          } else if (/^https?:\/\//i.test(url) || /^blob:/i.test(url)) {
            const fetchRes = await this.transport
              .send<{ result?: { value?: string | null } }>(
                dlSourceTabId,
                'Runtime.evaluate',
                {
                  expression: `(async (u) => {
                    const res = await fetch(u, { credentials: 'include' });
                    if (!res.ok) return null;
                    const buf = await res.arrayBuffer();
                    const bytes = new Uint8Array(buf);
                    let bin = '';
                    const chunk = 0x8000;
                    for (let i = 0; i < bytes.length; i += chunk) {
                      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
                    }
                    return btoa(bin);
                  })(${JSON.stringify(url)})`,
                  awaitPromise: true,
                  returnByValue: true,
                },
                dlSourceSessionId,
              )
              .catch(() => undefined);
            if (typeof fetchRes?.result?.value === 'string') {
              base64 = fetchRes.result.value;
            }
          }

          if (base64 === undefined && /^https?:\/\//i.test(url)) {
            const cookieRes = await this.transport
              .send<{ cookies?: Array<{ name: string; value: string }> }>(
                tabId,
                'Network.getCookies',
                { urls: [url] },
              )
              .catch(() => undefined);
            const cookieHeader = (cookieRes?.cookies ?? [])
              .filter((c) => c.name && c.value !== undefined)
              .map((c) => `${c.name}=${c.value}`)
              .join('; ');
            const headers: Record<string, string> = {};
            if (cookieHeader) headers.cookie = cookieHeader;
            const refererRes = await this.transport
              .send<{ result?: { value?: string } }>(
                tabId,
                'Runtime.evaluate',
                { expression: 'location.href', returnByValue: true },
                targetSessionId,
              )
              .catch(() => undefined);
            if (
              typeof refererRes?.result?.value === 'string' &&
              /^https?:\/\//i.test(refererRes.result.value)
            ) {
              headers.referer = refererRes.result.value;
            }

            const res = await fetch(url, {
              headers,
              redirect: 'follow',
              signal: AbortSignal.timeout(Math.min(timeoutMs, 15_000)),
            }).catch(() => undefined);
            if (res?.ok) {
              const buf = Buffer.from(await res.arrayBuffer());
              base64 = buf.toString('base64');
              if (!suggestedFilename) {
                const cdName = parseContentDispositionFilename(
                  res.headers.get('content-disposition'),
                );
                if (cdName) {
                  suggestedFilename = cdName;
                } else {
                  try {
                    const base = path.basename(new URL(res.url || url).pathname);
                    if (base && base !== '/') suggestedFilename = base;
                  } catch {
                    // ignore
                  }
                }
              }
            }
          }
        }

        if (base64 === undefined) {
          return {
            receipt: {
              kind: 'failed',
              action: 'download',
              tabId,
              reason: 'download_unreadable',
              suggestedFilename,
              downloadUrl: url,
              message: 'Download started but file bytes could not be captured.',
            },
          };
        }

        const bytes = Buffer.from(base64, 'base64').byteLength;
        const observation = options.observeAfter
          ? await this.observe(tabId, { includeScreenshot: false })
          : undefined;

        return {
          receipt: {
            kind: 'finished',
            action: 'download',
            tabId,
            changed: true,
            suggestedFilename,
            downloadUrl: url,
            bytes,
            observation,
          },
          base64,
          suggestedFilename,
          url,
        };
      } finally {
        unsubscribe();
        for (const target of fetchEnabledTargets.values()) {
          await this.transport
            .send(target.tabId, 'Fetch.disable', {}, target.sessionId)
            .catch(() => {});
        }
        if (windowOpenUrl !== undefined || formSubmitted) {
          const finalTabs = await this.listTabs().catch(() => [] as TabInfo[]);
          for (const t of finalTabs) {
            if (!existingTabIds.has(t.tabId)) {
              openedPopupTabIds.add(t.tabId);
            }
          }
        }
        await this.transport
          .send(
            tabId,
            'Runtime.evaluate',
            {
              expression: `(() => {
                if (window.__batonDlCapture && typeof window.__batonDlCapture.cleanup === 'function') {
                  window.__batonDlCapture.cleanup();
                }
                delete window.__batonDlFormSubmitted;
                delete window.__batonDlResult;
              })()`,
              returnByValue: true,
            },
            targetSessionId,
          )
          .catch(() => {});
        let closedAnyPopup = false;
        for (const popupTabId of openedPopupTabIds) {
          if (popupTabId !== tabId) {
            closedAnyPopup = true;
            await this.closeTab(popupTabId).catch(() =>
              this.detachTab(popupTabId).catch(() => {}),
            );
          }
        }
        if (closedAnyPopup) {
          await this.activateTab(tabId).catch(() => {});
        }
      }
    });
  }

  private static inferMimeType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    const map: Record<string, string> = {
      '.txt': 'text/plain',
      '.json': 'application/json',
      '.csv': 'text/csv',
      '.pdf': 'application/pdf',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.html': 'text/html',
      '.xml': 'application/xml',
      '.zip': 'application/zip',
      '.doc': 'application/msword',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls': 'application/vnd.ms-excel',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.mp4': 'video/mp4',
      '.mp3': 'audio/mpeg',
    };
    return map[ext] ?? 'application/octet-stream';
  }

  private async stageAndDeliverFilesViaScript(
    tabId: number,
    targetObjectId: string,
    files: string[],
    delivery: 'assign' | 'drop',
    sessionId?: string,
  ): Promise<{ status: string; count?: number }> {
    const token = randomUUID();
    const metadata: Array<{ name: string; type: string; size: number }> = [];
    const CHUNK_SIZE = 256 * 1024;
    const scriptFn = `function(tok, step, value) {
      const uploads = (globalThis.__batonUploadFiles ??= new Map());
      if (step === 'discard') {
        uploads.delete(tok);
        return { status: 'discarded' };
      }
      if (step === 'stage') {
        for (const kept of uploads.keys()) if (kept !== tok) uploads.delete(kept);
        const parts = uploads.get(tok) ?? [];
        uploads.set(tok, parts);
        const binary = atob(value.chunk);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        (parts[value.index] ??= []).push(bytes);
        return { status: 'staged' };
      }
      const parts = uploads.get(tok) ?? [];
      uploads.delete(tok);
      const view =
        (this && this.ownerDocument && this.ownerDocument.defaultView) || globalThis;
      const DataTransferCtor = view.DataTransfer || DataTransfer;
      const FileCtor = view.File || File;
      const EventCtor = view.Event || Event;
      const DragEventCtor = view.DragEvent || DragEvent;
      const transfer = new DataTransferCtor();
      if (step === 'assign') {
        const input = this;
        const Input = view.HTMLInputElement || globalThis.HTMLInputElement;
        if (
          typeof Input !== 'function' ||
          !(input instanceof Input) ||
          String(input.type).toLowerCase() !== 'file' ||
          input.disabled
        ) {
          return { status: 'not_file_input' };
        }
        if (value.length > 1 && !input.multiple) return { status: 'single_file_input' };
        for (let i = 0; i < value.length; i++) {
          const meta = value[i];
          const file = new FileCtor(
            parts[i] ?? [],
            meta.name,
            meta.type ? { type: meta.type } : {},
          );
          if (file.size !== meta.size) return { status: 'size_mismatch' };
          transfer.items.add(file);
        }
        input.files = transfer.files;
        input.dispatchEvent(new EventCtor('input', { bubbles: true, composed: true }));
        input.dispatchEvent(new EventCtor('change', { bubbles: true }));
        return { status: 'assigned', count: input.files.length };
      }
      if (step === 'drop') {
        const target = this;
        if (!target || target.nodeType !== 1 || !target.isConnected) {
          return { status: 'not_connected', count: 0 };
        }
        for (let i = 0; i < value.length; i++) {
          const meta = value[i];
          const file = new FileCtor(
            parts[i] ?? [],
            meta.name,
            meta.type ? { type: meta.type } : {},
          );
          if (file.size !== meta.size) return { status: 'size_mismatch', count: 0 };
          transfer.items.add(file);
        }
        const box = target.getBoundingClientRect();
        const point = {
          clientX: box.left + box.width / 2,
          clientY: box.top + box.height / 2,
        };
        const makeDrag = (evType) =>
          new DragEventCtor(evType, {
            bubbles: true,
            cancelable: true,
            composed: true,
            dataTransfer: transfer,
            ...point,
          });
        const fire = (evType) => {
          const event = makeDrag(evType);
          target.dispatchEvent(event);
          return event.defaultPrevented;
        };
        const wantsDrop = () => {
          const page = target.ownerDocument;
          const event = makeDrag('dragover');
          let before = null;
          let leaving = null;
          const entering = () => { before = event.defaultPrevented; };
          const left = () => { leaving = event.defaultPrevented; };
          page.addEventListener('dragover', entering, true);
          page.documentElement.addEventListener('dragover', left);
          try {
            target.dispatchEvent(event);
          } finally {
            page.removeEventListener('dragover', entering, true);
            page.documentElement.removeEventListener('dragover', left);
          }
          if (before !== false) return false;
          return leaving === null ? event.defaultPrevented : leaving;
        };
        fire('dragenter');
        if (!wantsDrop()) {
          fire('dragleave');
          return { status: 'ignored', count: 0 };
        }
        return fire('drop')
          ? { status: 'dropped', count: transfer.files.length }
          : { status: 'ignored', count: 0 };
      }
      return { status: 'unknown_step' };
    }`;

    try {
      for (let i = 0; i < files.length; i++) {
        const filePath = files[i];
        const buf = await fs.readFile(filePath);
        metadata.push({
          name: path.basename(filePath),
          type: BrowserCoreEngine.inferMimeType(filePath),
          size: buf.byteLength,
        });
        const b64 = buf.toString('base64');
        if (b64.length === 0) {
          await this.transport.send(
            tabId,
            'Runtime.callFunctionOn',
            {
              objectId: targetObjectId,
              functionDeclaration: scriptFn,
              arguments: [{ value: token }, { value: 'stage' }, { value: { index: i, chunk: '' } }],
              returnByValue: true,
            },
            sessionId,
          );
        } else {
          for (let offset = 0; offset < b64.length; offset += CHUNK_SIZE) {
            const chunk = b64.slice(offset, offset + CHUNK_SIZE);
            await this.transport.send(
              tabId,
              'Runtime.callFunctionOn',
              {
                objectId: targetObjectId,
                functionDeclaration: scriptFn,
                arguments: [{ value: token }, { value: 'stage' }, { value: { index: i, chunk } }],
                returnByValue: true,
              },
              sessionId,
            );
          }
        }
      }

      const finalRes = await this.transport.send<{
        result?: { value?: { status?: string; count?: number } };
      }>(
        tabId,
        'Runtime.callFunctionOn',
        {
          objectId: targetObjectId,
          functionDeclaration: scriptFn,
          arguments: [{ value: token }, { value: delivery }, { value: metadata }],
          returnByValue: true,
        },
        sessionId,
      );
      return {
        status: finalRes?.result?.value?.status ?? 'unknown',
        count: finalRes?.result?.value?.count,
      };
    } finally {
      await this.transport
        .send(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId: targetObjectId,
            functionDeclaration: scriptFn,
            arguments: [{ value: token }, { value: 'discard' }, { value: null }],
            returnByValue: true,
          },
          sessionId,
        )
        .catch(() => {});
    }
  }

  private async setFileInputWithFallback(
    tabId: number,
    target: { objectId?: string; backendNodeId?: number },
    files: string[],
    sessionId?: string,
  ): Promise<{ ok: boolean; reason?: string; message?: string }> {
    try {
      await this.transport.send(
        tabId,
        'DOM.setFileInputFiles',
        { ...target, files },
        sessionId,
      );
      return { ok: true };
    } catch {
      let resolvedObjectId = target.objectId;
      if (!resolvedObjectId && target.backendNodeId !== undefined) {
        const res = await this.transport
          .send<{ object?: { objectId?: string } }>(
            tabId,
            'DOM.resolveNode',
            { backendNodeId: target.backendNodeId },
            sessionId,
          )
          .catch(() => undefined);
        resolvedObjectId = res?.object?.objectId;
      }
      if (!resolvedObjectId) {
        return {
          ok: false,
          reason: 'not_file_input',
          message: 'DOM.setFileInputFiles failed and target object could not be resolved for script fallback.',
        };
      }
      const delivery = await this.stageAndDeliverFilesViaScript(
        tabId,
        resolvedObjectId,
        files,
        'assign',
        sessionId,
      );
      if (delivery.status === 'assigned') {
        return { ok: true };
      }
      return {
        ok: false,
        reason: delivery.status,
        message: `Fallback script file upload failed (${delivery.status}).`,
      };
    }
  }

  async uploadFiles(
    tabId: number,
    options: {
      ref?: ElementRef;
      x?: number;
      y?: number;
      files: string[];
      observeAfter?: boolean;
    },
  ): Promise<TypedReceipt> {
    if (this.userPausedTabs.has(tabId)) {
      return this.pausedReceipt('upload', tabId);
    }

    return this.withInputBracket(tabId, 'Uploading file…', async () => {
      let entry: ReturnType<RefRegistry['resolve']> | undefined;
      let objectId: string | null = null;
      let shouldReleaseObjectId = false;
      const targetDesc = options.ref
        ? options.ref
        : options.x !== undefined && options.y !== undefined
          ? `(${options.x}, ${options.y})`
          : 'target';

      if (options.ref) {
        entry = this.refs.resolve(tabId, options.ref);
        if (!entry) {
          return {
            kind: 'staleRef',
            action: 'upload',
            tabId,
            message: `Unknown or stale element ref "${options.ref}". Run browser_observe first.`,
          };
        }
        objectId = await resolveElementObjectId(this.transport, tabId, entry);
        if (!objectId) {
          return {
            kind: 'actionRefused',
            action: 'upload',
            tabId,
            reason: 'element_detached',
            message: `Element ${options.ref} is detached.`,
          };
        }
      } else if (options.x !== undefined && options.y !== undefined) {
        const hitEval = await this.transport
          .send<{ result?: { objectId?: string } }>(tabId, 'Runtime.evaluate', {
            expression: `((x, y) => {
              let doc = document;
              let cx = x;
              let cy = y;
              let el = null;
              for (let depth = 0; depth < 32; depth++) {
                const cur = doc && doc.elementFromPoint ? doc.elementFromPoint(cx, cy) : null;
                if (!cur || cur === el) break;
                el = cur;
                if (cur.shadowRoot && cur.shadowRoot.elementFromPoint) {
                  doc = cur.shadowRoot;
                  continue;
                }
                if (String(cur.tagName || '').toUpperCase() === 'IFRAME') {
                  let childDoc = null;
                  try {
                    childDoc = cur.contentDocument;
                  } catch {
                    childDoc = null;
                  }
                  if (childDoc && childDoc.elementFromPoint) {
                    const rect = cur.getBoundingClientRect();
                    cx -= rect.left + (cur.clientLeft || 0);
                    cy -= rect.top + (cur.clientTop || 0);
                    doc = childDoc;
                    continue;
                  }
                }
                break;
              }
              return el || null;
            })(${Math.round(options.x)}, ${Math.round(options.y)})`,
            returnByValue: false,
          })
          .catch(() => undefined);
        objectId = hitEval?.result?.objectId ?? null;
        shouldReleaseObjectId = Boolean(objectId);
        if (!objectId) {
          return {
            kind: 'actionRefused',
            action: 'upload',
            tabId,
            reason: 'element_not_found',
            message: `No element found at (${options.x}, ${options.y}).`,
          };
        }
      } else {
        return {
          kind: 'actionRefused',
          action: 'upload',
          tabId,
          reason: 'missing_target',
          message: 'Provide either ref or (x, y) coordinates.',
        };
      }

      try {
        const resolveFileInputDecl = `function() {
          const selector = 'input[type="file" i]:enabled:not([webkitdirectory])';
          const isFileInput = (el) =>
            Boolean(
              el &&
                el.nodeType === 1 &&
                String(el.tagName || '').toLowerCase() === 'input' &&
                String(el.type || '').toLowerCase() === 'file' &&
                !el.disabled &&
                !(el.hasAttribute && el.hasAttribute('webkitdirectory')),
            );
          if (isFileInput(this)) return { el: this, mode: 'direct' };
          const nested = this.querySelector && this.querySelector(selector);
          if (nested && isFileInput(nested)) return { el: nested, mode: 'associatedInput' };
          const label =
            (this.labels && this.labels[0]) ||
            (this.tagName === 'LABEL'
              ? this
              : (this.closest ? this.closest('label') : null));
          if (label && isFileInput(label.control)) {
            return { el: label.control, mode: 'associatedInput' };
          }
          const tag = String(this.tagName || '').toUpperCase();
          const role = String((this.getAttribute && this.getAttribute('role')) || '').toLowerCase();
          const isInteractiveTrigger =
            tag === 'BUTTON' ||
            tag === 'LABEL' ||
            tag === 'INPUT' ||
            role === 'button' ||
            Boolean(this.hasAttribute && this.hasAttribute('tabindex'));
          if (!isInteractiveTrigger) return null;
          const stopTags = new Set([
            'SECTION', 'MAIN', 'ARTICLE', 'NAV', 'HEADER', 'FOOTER', 'BODY', 'HTML',
          ]);
          let parent = this.parentElement;
          for (let depth = 0; parent && depth < 3; depth++, parent = parent.parentElement) {
            if (stopTags.has(String(parent.tagName || '').toUpperCase())) break;
            const matches = Array.from(parent.querySelectorAll(selector)).filter(isFileInput);
            if (matches.length === 1) {
              return { el: matches[0], mode: 'associatedInput' };
            }
            if (matches.length > 1) break;
          }
          return null;
        }`;

        const probe = await this.transport
          .send<{
            result?: {
              value?: {
                mode?: 'direct' | 'associatedInput' | 'none';
                multiple?: boolean;
                isSelf?: boolean;
                hasNestedFileInput?: boolean;
              };
            };
          }>(
            tabId,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: `function() {
                const found = (${resolveFileInputDecl}).call(this);
                if (!found) return { mode: 'none', multiple: false };
                return { mode: found.mode, multiple: Boolean(found.el.multiple) };
              }`,
              returnByValue: true,
            },
            entry?.sessionId,
          )
          .catch(() => undefined);

        const probeVal = probe?.result?.value;
        const detectedMode =
          probeVal?.mode ??
          (probeVal?.isSelf
            ? 'direct'
            : probeVal?.hasNestedFileInput
              ? 'associatedInput'
              : undefined);

        if (detectedMode === 'direct' || detectedMode === 'associatedInput') {
          if (options.files.length > 1 && probeVal?.multiple === false) {
            return {
              kind: 'actionRefused',
              action: 'upload',
              tabId,
              reason: 'single_file_input',
              message: `Element ${targetDesc} only accepts a single file, but ${options.files.length} files were provided.`,
            };
          }

          if (detectedMode === 'associatedInput') {
            const assocObj = await this.transport
              .send<{ result?: { objectId?: string } }>(
                tabId,
                'Runtime.callFunctionOn',
                {
                  objectId,
                  functionDeclaration: `function() {
                    const found = (${resolveFileInputDecl}).call(this);
                    return found ? found.el : null;
                  }`,
                  returnByValue: false,
                },
                entry?.sessionId,
              )
              .catch(() => undefined);
            const childObjectId = assocObj?.result?.objectId;
            if (!childObjectId) {
              return {
                kind: 'actionRefused',
                action: 'upload',
                tabId,
                reason: 'not_file_input',
                message: `Failed to resolve associated file input for ${targetDesc}.`,
              };
            }
            const delivered = await this.setFileInputWithFallback(
              tabId,
              { objectId: childObjectId },
              options.files,
              entry?.sessionId,
            );
            if (!delivered.ok) {
              return {
                kind: 'actionRefused',
                action: 'upload',
                tabId,
                reason: delivered.reason ?? 'upload_failed',
                message: delivered.message ?? `Failed to upload files to ${targetDesc}.`,
              };
            }
          } else {
            const directTarget = entry
              ? { backendNodeId: entry.backendNodeId }
              : { objectId };
            const delivered = await this.setFileInputWithFallback(
              tabId,
              directTarget,
              options.files,
              entry?.sessionId,
            );
            if (!delivered.ok) {
              return {
                kind: 'actionRefused',
                action: 'upload',
                tabId,
                reason: delivered.reason ?? 'upload_failed',
                message: delivered.message ?? `Failed to upload files to ${targetDesc}.`,
              };
            }
          }
        } else {
          // File chooser fallback:
          // intercept native file chooser dialog, click the button when actionable, and populate backendNodeId.
          // If no actionable click point exists or no chooser opens, still try the DragEvent drop-carrier fallback.
          let targetPoint: Point | null = null;
          if (entry) {
            const resolved = await resolveActionablePoint(this.transport, tabId, entry);
            if (resolved.actionable && resolved.x !== undefined && resolved.y !== undefined) {
              targetPoint = { x: resolved.x, y: resolved.y };
            }
          } else {
            targetPoint = { x: options.x!, y: options.y! };
          }

          let chooser: { backendNodeId?: number; mode?: string } | null = null;
          let cleanupChooser: (() => Promise<void>) | undefined;

          if (targetPoint !== null) {
            let resolveChooser!: (
              payload: { backendNodeId?: number; mode?: string } | null,
            ) => void;
            const chooserPromise = new Promise<{ backendNodeId?: number; mode?: string } | null>(
              (resolve) => {
                resolveChooser = resolve;
              },
            );
            const timer = setTimeout(() => resolveChooser(null), 3000);
            const unsubscribe = this.transport.onEvent((ev) => {
              if (
                ev.tabId === tabId &&
                ev.method === 'Page.fileChooserOpened' &&
                (ev.sessionId ?? undefined) === (entry?.sessionId ?? undefined)
              ) {
                clearTimeout(timer);
                resolveChooser(
                  (ev.params as { backendNodeId?: number; mode?: string } | undefined) ?? {},
                );
              }
            });

            cleanupChooser = async () => {
              clearTimeout(timer);
              unsubscribe();
              await this.transport
                .send(
                  tabId,
                  'Page.setInterceptFileChooserDialog',
                  { enabled: false },
                  entry?.sessionId,
                )
                .catch(() => undefined);
            };

            try {
              await this.transport.send(
                tabId,
                'Page.setInterceptFileChooserDialog',
                { enabled: true },
                entry?.sessionId,
              );
              const from = this.lastPointerByTab.get(tabId) ?? {
                x: Math.max(0, targetPoint.x - 120),
                y: Math.max(0, targetPoint.y - 80),
              };
              const landed = await clickAtPoint(this.transport, tabId, targetPoint, from, {
                motionProfile: 'instant',
                sessionId: entry?.sessionId,
              });
              this.lastPointerByTab.set(tabId, landed);

              chooser = await chooserPromise;
            } catch (err) {
              await cleanupChooser();
              throw err;
            }
          }

          try {
            if (!chooser?.backendNodeId) {
              // Drag-and-drop fallback:
              // create a detached <input type="file" multiple> in the target's own realm,
              // populate via CDP, and dispatch DragEvents.
              let dropped = false;
              let carrierObjectId: string | undefined;
              try {
                const carrierEval = await this.transport
                  .send<{ result?: { objectId?: string } }>(
                    tabId,
                    'Runtime.callFunctionOn',
                    {
                      objectId,
                      functionDeclaration: `function() {
                        const doc = (this && this.ownerDocument) || document;
                        const inp = doc.createElement('input');
                        inp.type = 'file';
                        inp.multiple = true;
                        return inp;
                      }`,
                      returnByValue: false,
                    },
                    entry?.sessionId,
                  )
                  .catch(() => undefined);
                carrierObjectId = carrierEval?.result?.objectId;
                if (carrierObjectId) {
                  try {
                    await this.transport.send(
                      tabId,
                      'DOM.setFileInputFiles',
                      { objectId: carrierObjectId, files: options.files },
                      entry?.sessionId,
                    );
                    const dropRes = await this.transport
                      .send<{ result?: { value?: { status?: string; count?: number } } }>(
                        tabId,
                        'Runtime.callFunctionOn',
                        {
                          objectId,
                          functionDeclaration: `function(carrier) {
                            const target = this;
                            if (!target || target.nodeType !== 1 || !target.isConnected) {
                              return { status: 'not_connected', count: 0 };
                            }
                            if (
                              !carrier ||
                              carrier.nodeType !== 1 ||
                              String(carrier.tagName || '').toLowerCase() !== 'input' ||
                              !carrier.files ||
                              carrier.files.length === 0
                            ) {
                              return { status: 'no_files', count: 0 };
                            }
                            const view =
                              (target.ownerDocument && target.ownerDocument.defaultView) ||
                              globalThis;
                            const DataTransferCtor = view.DataTransfer || DataTransfer;
                            const DragEventCtor = view.DragEvent || DragEvent;
                            const transfer = new DataTransferCtor();
                            for (const file of carrier.files) transfer.items.add(file);
                            const box = target.getBoundingClientRect();
                            const point = {
                              clientX: box.left + box.width / 2,
                              clientY: box.top + box.height / 2,
                            };
                            const makeDrag = (evType) =>
                              new DragEventCtor(evType, {
                                bubbles: true,
                                cancelable: true,
                                composed: true,
                                dataTransfer: transfer,
                                ...point,
                              });
                            const fire = (evType) => {
                              const event = makeDrag(evType);
                              target.dispatchEvent(event);
                              return event.defaultPrevented;
                            };
                            const wantsDrop = () => {
                              const page = target.ownerDocument;
                              const event = makeDrag('dragover');
                              let before = null;
                              let leaving = null;
                              const entering = () => { before = event.defaultPrevented; };
                              const left = () => { leaving = event.defaultPrevented; };
                              page.addEventListener('dragover', entering, true);
                              page.documentElement.addEventListener('dragover', left);
                              try {
                                target.dispatchEvent(event);
                              } finally {
                                page.removeEventListener('dragover', entering, true);
                                page.documentElement.removeEventListener('dragover', left);
                              }
                              if (before !== false) return false;
                              return leaving === null ? event.defaultPrevented : leaving;
                            };
                            fire('dragenter');
                            if (!wantsDrop()) {
                              fire('dragleave');
                              return { status: 'ignored', count: 0 };
                            }
                            return fire('drop')
                              ? { status: 'dropped', count: carrier.files.length }
                              : { status: 'ignored', count: 0 };
                          }`,
                          arguments: [{ objectId: carrierObjectId }],
                          returnByValue: true,
                        },
                        entry?.sessionId,
                      )
                      .catch(() => undefined);
                    dropped = dropRes?.result?.value?.status === 'dropped';
                  } catch {
                    // When CDP denies local paths (e.g. -32000 Not allowed), fall back to chunked DataTransfer+File drop.
                    const scriptDrop = await this.stageAndDeliverFilesViaScript(
                      tabId,
                      objectId,
                      options.files,
                      'drop',
                      entry?.sessionId,
                    ).catch(() => ({ status: 'failed' }));
                    dropped = scriptDrop.status === 'dropped';
                  }
                }
              } finally {
                if (carrierObjectId) {
                  await this.transport
                    .send(
                      tabId,
                      'Runtime.releaseObject',
                      { objectId: carrierObjectId },
                      entry?.sessionId,
                    )
                    .catch(() => {});
                }
              }

              if (!dropped) {
                return {
                  kind: 'actionRefused',
                  action: 'upload',
                  tabId,
                  reason: 'not_file_input',
                  message: `Element ${targetDesc} is not an enabled <input type="file">, did not open a file chooser, and could not accept a file drop.`,
                };
              }
            } else {
              if (options.files.length > 1 && chooser.mode !== 'selectMultiple') {
                return {
                  kind: 'actionRefused',
                  action: 'upload',
                  tabId,
                  reason: 'single_file_input',
                  message: `File chooser for ${targetDesc} only accepts a single file, but ${options.files.length} files were provided.`,
                };
              }
              const delivered = await this.setFileInputWithFallback(
                tabId,
                { backendNodeId: chooser.backendNodeId },
                options.files,
                entry?.sessionId,
              );
              if (!delivered.ok) {
                return {
                  kind: 'actionRefused',
                  action: 'upload',
                  tabId,
                  reason: delivered.reason ?? 'upload_failed',
                  message: delivered.message ?? `Failed to upload files to ${targetDesc}.`,
                };
              }
            }
          } finally {
            if (cleanupChooser) {
              await cleanupChooser();
            }
          }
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
      } finally {
        if (shouldReleaseObjectId && objectId) {
          await this.transport
            .send(tabId, 'Runtime.releaseObject', { objectId }, entry?.sessionId)
            .catch(() => {});
        }
      }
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
    options: {
      fullPage?: boolean;
      ref?: ElementRef;
      redactPasswords?: boolean;
      format?: 'png' | 'jpeg';
      quality?: number;
      maxDimension?: number;
    } = {},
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
      format: options.format,
      quality: options.quality,
      maxDimension: options.maxDimension,
    });
  }

  async capturePdf(
    tabId: number,
    options: PdfCaptureOptions = {},
  ): Promise<PdfCaptureResult> {
    await this.ensureAttached(tabId);
    return capturePdf(this.transport, tabId, options);
  }

  async getConsole(
    tabId: number,
    options: { errorsOnly?: boolean; filter?: string; limit?: number; clear?: boolean } = {},
  ): Promise<ConsoleEntry[]> {
    await this.ensureAttached(tabId);
    return this.diagnostics.getConsole(tabId, options);
  }

  async listNetwork(
    tabId: number,
    options: {
      includeStatic?: boolean;
      errorsOnly?: boolean;
      filter?: string;
      limit?: number;
      clear?: boolean;
    } = {},
  ): Promise<NetworkEntrySummary[]> {
    await this.ensureAttached(tabId);
    return this.diagnostics.listNetwork(tabId, options);
  }

  async getNetworkDetail(
    tabId: number,
    requestId: number,
    options: { includeBody?: boolean; includeAuthHeaders?: boolean; maxChars?: number } = {},
  ): Promise<NetworkEntryDetail> {
    await this.ensureAttached(tabId);
    return this.diagnostics.getNetworkDetail(tabId, requestId, options);
  }

  async evalInPage(
    tabId: number,
    options: {
      expression: string;
      ref?: ElementRef;
      timeoutMs?: number;
      maxChars?: number;
    },
  ): Promise<EvalResult> {
    await this.ensureAttached(tabId);
    if (this.userPausedTabs.has(tabId)) {
      return {
        ok: false,
        error:
          'User is currently in control of this tab. Wait for user to click "Give Control Back" or switch tabs.',
      };
    }
    const maxChars = Math.max(1, Math.min(options.maxChars ?? 10_000, 50_000));
    const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 10_000, 30_000));
    const src = options.expression;

    const serializerSnippet = `
      const __safeSerialize = (val) => {
        if (val === undefined) return { type: 'undefined', text: 'undefined' };
        if (val === null) return { type: 'null', text: 'null' };
        const t = typeof val;
        if (t === 'string') return { type: 'string', text: val };
        if (t === 'number' || t === 'boolean' || t === 'bigint') return { type: t, text: String(val) };
        try {
          const seen = new WeakSet();
          const json = JSON.stringify(val, (_k, v) => {
            if (typeof v === 'bigint') return v.toString();
            if (v && typeof v === 'object') {
              if (seen.has(v)) return '[Circular]';
              seen.add(v);
            }
            return v;
          });
          return { type: Array.isArray(val) ? 'array' : t, text: json ?? String(val) };
        } catch {
          return { type: t, text: String(val) };
        }
      };
    `;

    let raw:
      | {
          result?: {
            value?: { ok?: boolean; type?: string; text?: string; error?: string };
          };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }
      | undefined;

    try {
      if (options.ref) {
        const refEntry = this.refs.resolve(tabId, options.ref);
        if (!refEntry) {
          return { ok: false, error: `Unknown or stale element ref "${options.ref}".` };
        }
        const objectId = await resolveElementObjectId(this.transport, tabId, refEntry);
        if (!objectId) {
          return { ok: false, error: `Element "${options.ref}" is no longer connected.` };
        }
        try {
          raw = await this.transport.send(
            tabId,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: `async function() {
                ${serializerSnippet}
                let __timer;
                try {
                  const __fn = (${src}\n);
                  const __run = (async () => await (typeof __fn === 'function' ? __fn(this) : __fn))();
                  __run.catch(() => {});
                  const __timeout = new Promise((_, __rej) => {
                    __timer = setTimeout(() => __rej(new Error('Evaluation timed out after ${timeoutMs}ms')), ${timeoutMs});
                  });
                  const __out = await Promise.race([__run, __timeout]);
                  return { ok: true, ...__safeSerialize(__out) };
                } catch (err) {
                  return { ok: false, error: err && err.message ? String(err.message) : String(err) };
                } finally {
                  clearTimeout(__timer);
                }
              }`,
              awaitPromise: true,
              returnByValue: true,
            },
            refEntry.sessionId,
          );
        } finally {
          await this.transport
            .send(tabId, 'Runtime.releaseObject', { objectId }, refEntry.sessionId)
            .catch(() => {});
        }
      } else {
        raw = await this.transport.send(tabId, 'Runtime.evaluate', {
          expression: `(async () => {
            ${serializerSnippet}
            let __timer;
            try {
              const __fn = (${src}\n);
              const __run = (async () => await (typeof __fn === 'function' ? __fn() : __fn))();
              __run.catch(() => {});
              const __timeout = new Promise((_, __rej) => {
                __timer = setTimeout(() => __rej(new Error('Evaluation timed out after ${timeoutMs}ms')), ${timeoutMs});
              });
              const __out = await Promise.race([__run, __timeout]);
              return { ok: true, ...__safeSerialize(__out) };
            } catch (err) {
              return { ok: false, error: err && err.message ? String(err.message) : String(err) };
            } finally {
              clearTimeout(__timer);
            }
          })()`,
          awaitPromise: true,
          returnByValue: true,
          timeout: timeoutMs,
        });
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (raw?.exceptionDetails) {
      return {
        ok: false,
        error:
          raw.exceptionDetails.exception?.description ??
          raw.exceptionDetails.text ??
          'Evaluation failed',
      };
    }

    const payload = raw?.result?.value;
    if (!payload) {
      return { ok: true, type: 'undefined', value: 'undefined' };
    }
    if (!payload.ok) {
      return { ok: false, error: payload.error ?? 'Evaluation failed' };
    }

    const text = payload.text ?? '';
    if (text.length > maxChars) {
      return {
        ok: true,
        type: payload.type,
        value: `${text.slice(0, maxChars)}\n… (truncated at ${maxChars} of ${text.length} chars)`,
        truncated: true,
      };
    }
    return {
      ok: true,
      type: payload.type,
      value: text,
    };
  }

  async runProgram(
    tabId: number,
    steps: ProgramStep[],
    options: { timeoutMs?: number; maxSteps?: number; observe?: ObserveMode } = {},
  ): Promise<ProgramResult> {
    await this.ensureAttached(tabId);
    return runPageProgram(this, tabId, steps, options);
  }
}
