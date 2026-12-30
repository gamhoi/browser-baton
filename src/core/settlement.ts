import type { ReadinessKind, TransitionKind } from '../shared/protocol.js';
import type { CdpTransport } from './cdp.js';

export interface TabLifecycleState {
  navSeq: number;
  loading: boolean;
  lastNavTs: number;
  lastUrl?: string;
  mainFrameId?: string;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TabLifecycleTracker {
  private readonly states = new Map<number, TabLifecycleState>();

  constructor(private readonly transport: CdpTransport) {
    this.transport.onEvent(({ tabId, method, params, sessionId }) => {
      if (sessionId) return;
      this.handleCdpEvent(tabId, method, params);
    });
  }

  private getOrCreate(tabId: number): TabLifecycleState {
    let st = this.states.get(tabId);
    if (!st) {
      st = { navSeq: 0, loading: false, lastNavTs: 0 };
      this.states.set(tabId, st);
    }
    return st;
  }

  private isMainFrameEvent(
    st: TabLifecycleState,
    params?: Record<string, unknown>,
  ): boolean {
    const frameId = typeof params?.frameId === 'string' ? params.frameId : undefined;
    return !st.mainFrameId || !frameId || frameId === st.mainFrameId;
  }

  private handleCdpEvent(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ): void {
    const st = this.getOrCreate(tabId);

    switch (method) {
      case 'Page.frameStartedLoading': {
        if (this.isMainFrameEvent(st, params)) {
          st.loading = true;
        }
        break;
      }
      case 'Page.frameNavigated': {
        const frame = params?.frame as
          | { id?: string; parentId?: string; url?: string }
          | undefined;
        if (!frame?.parentId) {
          if (typeof frame?.id === 'string' && frame.id) {
            st.mainFrameId = frame.id;
          }
          st.navSeq += 1;
          st.loading = true;
          st.lastNavTs = Date.now();
          if (frame?.url) st.lastUrl = frame.url;
        }
        break;
      }
      case 'Page.navigatedWithinDocument': {
        if (this.isMainFrameEvent(st, params)) {
          st.navSeq += 1;
          st.lastNavTs = Date.now();
          if (typeof params?.url === 'string' && params.url) {
            st.lastUrl = params.url;
          }
        }
        break;
      }
      case 'Page.frameStoppedLoading': {
        if (this.isMainFrameEvent(st, params)) {
          st.loading = false;
        }
        break;
      }
      case 'Page.domContentEventFired':
      case 'Page.loadEventFired': {
        st.loading = false;
        break;
      }
      case 'Page.lifecycleEvent': {
        if (!this.isMainFrameEvent(st, params)) break;
        const name = params?.name;
        if (name === 'load' || name === 'DOMContentLoaded' || name === 'networkIdle') {
          st.loading = false;
        }
        break;
      }
    }
  }

  clearTab(tabId: number): void {
    this.states.delete(tabId);
  }

  getNavSeq(tabId: number): number {
    return this.states.get(tabId)?.navSeq ?? 0;
  }

  isLoading(tabId: number): boolean {
    return this.states.get(tabId)?.loading ?? false;
  }

  snapshotState(tabId: number): { navSeq: number; loading: boolean } {
    const st = this.states.get(tabId);
    return {
      navSeq: st?.navSeq ?? 0,
      loading: st?.loading ?? false,
    };
  }

  async waitForSettlement(
    tabId: number,
    before: { navSeq: number; loading: boolean },
    options: { timeoutMs?: number; minWaitMs?: number } = {},
  ): Promise<{ transition: TransitionKind; readiness: ReadinessKind }> {
    const timeoutMs = options.timeoutMs ?? 6000;
    const minWaitMs = options.minWaitMs ?? 120;

    await sleep(minWaitMs);

    const navTriggered =
      this.getNavSeq(tabId) > before.navSeq || this.isLoading(tabId);

    if (!navTriggered) {
      return { transition: 'noNavigation', readiness: 'ready' };
    }

    const deadline = Date.now() + timeoutMs;
    let completed = false;

    while (Date.now() < deadline) {
      const stillLoading = this.isLoading(tabId);
      let readyState: string | undefined;
      let evalFailed = false;
      try {
        const res = await this.transport.send<{ result?: { value?: string } }>(
          tabId,
          'Runtime.evaluate',
          {
            expression: 'document.readyState',
            returnByValue: true,
          },
        );
        const rawVal = res?.result?.value;
        readyState = typeof rawVal === 'string' ? rawVal : undefined;
      } catch {
        evalFailed = true;
        readyState = undefined;
      }

      if (!stillLoading && !evalFailed && readyState === 'complete') {
        completed = true;
        break;
      }
      await sleep(100);
    }

    // Real rAF render fence with visibilityState guard for background tabs
    await this.waitForRenderFence(tabId, 300);
    return {
      transition: 'navigation',
      readiness: completed ? 'ready' : 'bounded',
    };
  }

  async waitForRenderFence(tabId: number, timeoutMs = 400): Promise<void> {
    const bounded = Math.max(50, timeoutMs);
    await this.transport
      .send(tabId, 'Runtime.evaluate', {
        expression: `new Promise((resolve) => {
          let frame;
          const finish = (v) => {
            if (frame) cancelAnimationFrame(frame);
            clearTimeout(timer);
            resolve(v);
          };
          const timer = setTimeout(() => finish(document.visibilityState === 'hidden'), ${bounded});
          if (document.visibilityState === 'hidden' || typeof requestAnimationFrame !== 'function') {
            finish(document.visibilityState === 'hidden');
            return;
          }
          frame = requestAnimationFrame(() => {
            frame = requestAnimationFrame(() => finish(true));
          });
        })`,
        awaitPromise: true,
        returnByValue: true,
      })
      .catch(() => {});
  }

  async waitForDomStable(
    tabId: number,
    timeoutMs = 8000,
    quietMs = 300,
  ): Promise<boolean> {
    const boundedTimeout = Math.max(200, timeoutMs);
    const boundedQuiet = Math.max(50, Math.min(quietMs, boundedTimeout));
    try {
      const res = await this.transport.send<{ result?: { value?: boolean } }>(
        tabId,
        'Runtime.evaluate',
        {
          expression: `new Promise((resolve) => {
            const root = document.documentElement || document.body;
            if (!root || typeof MutationObserver !== 'function') {
              setTimeout(() => resolve(true), ${boundedQuiet});
              return;
            }
            let done = false;
            let quietTimer = null;
            const maxTimer = setTimeout(() => {
              if (done) return;
              done = true;
              observer.disconnect();
              resolve(false);
            }, ${boundedTimeout});
            const arm = () => {
              if (quietTimer) clearTimeout(quietTimer);
              quietTimer = setTimeout(() => {
                if (done) return;
                done = true;
                clearTimeout(maxTimer);
                observer.disconnect();
                resolve(true);
              }, ${boundedQuiet});
            };
            const observer = new MutationObserver(arm);
            observer.observe(root, { childList: true, subtree: true, attributes: true });
            arm();
          })`,
          awaitPromise: true,
          returnByValue: true,
        },
      );
      if (typeof res?.result?.value === 'boolean') {
        return res.result.value;
      }
      await sleep(boundedQuiet);
      return true;
    } catch {
      await sleep(boundedQuiet);
      return false;
    }
  }

  async waitForNetworkIdle(tabId: number, timeoutMs = 8000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let idleSince: number | null = null;

    while (Date.now() < deadline) {
      let readyState: string | undefined;
      let evalFailed = false;
      try {
        const res = await this.transport.send<{ result?: { value?: string } }>(
          tabId,
          'Runtime.evaluate',
          {
            expression: 'document.readyState',
            returnByValue: true,
          },
        );
        const rawVal = res?.result?.value;
        readyState = typeof rawVal === 'string' ? rawVal : undefined;
      } catch {
        evalFailed = true;
        readyState = undefined;
      }

      const settled = !this.isLoading(tabId) && !evalFailed && readyState === 'complete';

      if (settled) {
        if (idleSince === null) idleSince = Date.now();
        if (Date.now() - idleSince >= 250) return true;
      } else {
        idleSince = null;
      }
      await sleep(100);
    }

    return false;
  }
}
