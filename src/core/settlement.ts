import type { ReadinessKind, TransitionKind } from '../shared/protocol.js';
import type { CdpTransport } from './cdp.js';

export interface TabLifecycleState {
  navSeq: number;
  loading: boolean;
  lastNavTs: number;
  lastUrl?: string;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TabLifecycleTracker {
  private readonly states = new Map<number, TabLifecycleState>();

  constructor(private readonly transport: CdpTransport) {
    this.transport.onEvent(({ tabId, method, params }) => {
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

  private handleCdpEvent(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ): void {
    const st = this.getOrCreate(tabId);

    switch (method) {
      case 'Page.frameStartedLoading': {
        st.loading = true;
        break;
      }
      case 'Page.frameNavigated': {
        const frame = params?.frame as { parentId?: string; url?: string } | undefined;
        if (!frame?.parentId) {
          st.navSeq += 1;
          st.loading = true;
          st.lastNavTs = Date.now();
          if (frame?.url) st.lastUrl = frame.url;
        }
        break;
      }
      case 'Page.frameStoppedLoading':
      case 'Page.loadEventFired': {
        st.loading = false;
        break;
      }
      case 'Page.lifecycleEvent': {
        const name = params?.name;
        if (name === 'load' || name === 'networkIdle') {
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
        readyState = undefined;
      }

      if (!stillLoading && (readyState === 'complete' || readyState === undefined)) {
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
          if (typeof requestAnimationFrame !== 'function') {
            finish(false);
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
        readyState = undefined;
      }

      const settled =
        !this.isLoading(tabId) &&
        (readyState === 'complete' || readyState === undefined);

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
