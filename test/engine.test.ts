import assert from 'node:assert/strict';
import test from 'node:test';
import type { CdpEventListener, CdpTransport } from '../src/core/cdp.js';
import { BrowserCoreEngine } from '../src/core/engine.js';

function createEngineMockTransport(opts: {
  urlAfterClick?: string;
  obscuredOnClick?: boolean;
  botCheckAfterClick?: boolean;
  emitNavOnClick?: boolean;
  navDelayMs?: number;
  blankTargetClick?: boolean;
  clickStateSignatures?: string[];
}) {
  const hostCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const clickSigs = opts.clickStateSignatures ? [...opts.clickStateSignatures] : null;
  let currentUrl = 'https://app.example.com/form';
  let clicked = false;
  const eventListeners = new Set<CdpEventListener>();
  let pausedListener: ((ev: { tabId: number }) => void) | null = null;
  let resumedListener: ((ev: { tabId: number; reason?: string }) => void) | null = null;
  let approvalListener:
    | ((ev: { tabId: number; approvalId: string; approved: boolean }) => void)
    | null = null;

  const emitCdpEvent = (
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ) => {
    for (const l of eventListeners) l({ tabId, method, params });
  };

  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent(listener) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    onUserPaused(listener) {
      pausedListener = listener;
      return () => {
        pausedListener = null;
      };
    },
    onUserResumed(listener) {
      resumedListener = listener;
      return () => {
        resumedListener = null;
      };
    },
    onApprovalDecision(listener) {
      approvalListener = listener;
      return () => {
        approvalListener = null;
      };
    },
    async hostCall(method, params) {
      hostCalls.push({ method, params: params as Record<string, unknown> });
      if (method === 'tabs.list') {
        return [
          {
            tabId: 1,
            windowId: 1,
            url: currentUrl,
            title: 'Form',
            active: true,
            attached: true,
          },
        ];
      }
      return { ok: true };
    },
    async send(_tabId, method, params) {
      cdpCalls.push({ method, params });
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', url: currentUrl } } } as never;
      }
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800, scale: 1 },
          cssContentSize: { width: 1280, height: 1000 },
        } as never;
      }
      if (method === 'DOMSnapshot.captureSnapshot') {
        return { strings: [], documents: [] } as never;
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['b1', 'i1'] },
            {
              nodeId: 'b1',
              parentId: 'r',
              role: { value: 'button' },
              name: { value: 'Continue' },
              backendDOMNodeId: 101,
              childIds: [],
            },
            {
              nodeId: 'i1',
              parentId: 'r',
              role: { value: 'textbox' },
              name: { value: 'Name' },
              backendDOMNodeId: 102,
              childIds: [],
            },
          ],
        } as never;
      }
      if (method === 'Runtime.evaluate') {
        if (params?.expression === 'document.readyState') {
          return { result: { value: 'complete' } } as never;
        }
        if (String(params?.expression ?? '').includes('__batonClickState') && clickSigs) {
          const sig = clickSigs.shift() ?? 'sig-default';
          return { result: { value: { __batonClickState: true, sig } } } as never;
        }
        return {
          result: {
            value: {
              url: currentUrl,
              title: 'Form',
              signals: clicked && opts.botCheckAfterClick ? [{ kind: 'botCheck' }] : [],
            },
          },
        } as never;
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj-x' } } as never;
      }
      if (method === 'DOM.scrollIntoViewIfNeeded' || method === 'DOM.focus') {
        return {} as never;
      }
      if (method === 'DOM.getContentQuads') {
        return { quads: [[10, 10, 110, 10, 110, 50, 10, 50]] } as never;
      }
      if (method === 'Runtime.callFunctionOn') {
        const fn = String(params?.functionDeclaration ?? '');
        if (fn.includes('elementsFromPoint')) {
          if (opts.obscuredOnClick) {
            return {
              result: {
                value: {
                  hit: false,
                  obscuredBy: { tag: 'div', id: 'modal' },
                },
              },
            } as never;
          }
          return { result: { value: { hit: true, x: 60, y: 30 } } } as never;
        }
        if (fn.includes('element_inert_or_hidden') || fn.includes('checkVisibility')) {
          return { result: { value: { ok: true } } } as never;
        }
        if (fn.includes('formtarget')) {
          return {
            result: { value: { opensNewTab: Boolean(opts.blankTargetClick) } },
          } as never;
        }
        if (fn.includes('HTMLInputElement')) {
          return {
            result: { value: { isSelf: true, hasNestedFileInput: false } },
          } as never;
        }
        return { result: { value: { value: 'Alice', contentEditable: false } } } as never;
      }
      if (method === 'DOM.setFileInputFiles') {
        return {} as never;
      }
      if (method === 'Input.dispatchMouseEvent') {
        if (params?.type === 'mouseReleased' && !clicked) {
          clicked = true;
          if (opts.urlAfterClick) {
            currentUrl = opts.urlAfterClick;
          }
          if (opts.emitNavOnClick) {
            emitCdpEvent(1, 'Page.frameNavigated', { frame: { url: currentUrl } });
            setTimeout(() => {
              emitCdpEvent(1, 'Page.frameStoppedLoading', {});
            }, opts.navDelayMs ?? 180);
          }
        }
        return {} as never;
      }
      if (method === 'Input.dispatchKeyEvent' || method === 'Input.insertText') {
        return {} as never;
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  };

  return {
    transport,
    hostCalls,
    cdpCalls,
    emitCdpEvent,
    emitUserPaused: (tabId: number) => pausedListener?.({ tabId }),
    emitUserResumed: (tabId: number, reason?: string) =>
      resumedListener?.({ tabId, reason }),
    emitApprovalDecision: (tabId: number, approvalId: string, approved: boolean) =>
      approvalListener?.({ tabId, approvalId, approved }),
  };
}

test('BrowserCoreEngine brackets input lock around click and returns receipt', async () => {
  const { transport, hostCalls } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);

  await engine.observe(1);
  const receipt = await engine.click(1, { ref: 'e1', motionProfile: 'instant' });

  assert.equal(receipt.kind, 'finished');
  assert.ok(hostCalls.some((c) => c.method === 'input.bracketStart'));
  assert.ok(hostCalls.some((c) => c.method === 'input.bracketEnd'));
  assert.ok(hostCalls.some((c) => c.method === 'overlay.pointer'));
});

test('runProgram trips siteChanged tripwire immediately when origin changes', async () => {
  const { transport } = createEngineMockTransport({
    urlAfterClick: 'https://auth.other.com/login',
  });
  const engine = new BrowserCoreEngine(transport);

  const res = await engine.runProgram(1, [
    { kind: 'click', ref: 'e1', motionProfile: 'instant' },
    { kind: 'fill', ref: 'e2', value: 'Alice' },
  ]);

  assert.equal(res.endedBy, 'siteChanged');
  assert.equal(res.completedSteps, 1);
  assert.equal(res.finalObservation?.url, 'https://auth.other.com/login');
});

test('runProgram trips obscuredBy tripwire when target is covered by modal', async () => {
  const { transport } = createEngineMockTransport({ obscuredOnClick: true });
  const engine = new BrowserCoreEngine(transport);

  const res = await engine.runProgram(1, [
    { kind: 'click', ref: 'e1', motionProfile: 'instant' },
    { kind: 'fill', ref: 'e2', value: 'Alice' },
  ]);

  assert.equal(res.endedBy, 'obscuredBy');
  assert.equal(res.completedSteps, 1);
  assert.equal(res.stepReceipts[0]?.obscuredBy?.id, 'modal');
});

test('userPaused blocks mutating actions and userResumed restores execution', async () => {
  const { transport, emitUserPaused, emitUserResumed } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);

  await engine.observe(1);
  emitUserPaused(1);
  assert.deepEqual(engine.getPausedTabIds(), [1]);

  const pausedClick = await engine.click(1, { ref: 'e1', motionProfile: 'instant' });
  const pausedFill = await engine.fill(1, { ref: 'e2', value: 'Alice' });
  const pausedSelect = await engine.select(1, { ref: 'e1', value: 'x' });
  const pausedScroll = await engine.scroll(1, { direction: 'down' });

  assert.equal(pausedClick.kind, 'userPaused');
  assert.equal(pausedFill.kind, 'userPaused');
  assert.equal(pausedSelect.kind, 'userPaused');
  assert.equal(pausedScroll.kind, 'userPaused');

  // Calling observe should NOT accidentally clear userPaused
  await engine.observe(1);
  assert.deepEqual(engine.getPausedTabIds(), [1]);

  emitUserResumed(1, 'tab_switched');
  assert.deepEqual(engine.getPausedTabIds(), []);

  const resumedClick = await engine.click(1, { ref: 'e1', motionProfile: 'instant' });
  assert.equal(resumedClick.kind, 'finished');
});

test('runProgram trips botCheck tripwire when botCheck signal appears', async () => {
  const { transport } = createEngineMockTransport({ botCheckAfterClick: true });
  const engine = new BrowserCoreEngine(transport);

  const res = await engine.runProgram(1, [
    { kind: 'click', ref: 'e1', motionProfile: 'instant' },
    { kind: 'fill', ref: 'e2', value: 'Alice' },
  ]);

  assert.equal(res.endedBy, 'botCheck');
  assert.equal(res.completedSteps, 1);
});

test('click waits for Page.frameStoppedLoading settlement and reports navigation transition', async () => {
  const { transport } = createEngineMockTransport({
    urlAfterClick: 'https://app.example.com/step2',
    emitNavOnClick: true,
    navDelayMs: 180,
  });
  const engine = new BrowserCoreEngine(transport);

  await engine.observe(1);
  const start = Date.now();
  const receipt = await engine.click(1, { ref: 'e1', motionProfile: 'instant' });
  const elapsed = Date.now() - start;

  assert.equal(receipt.kind, 'finished');
  assert.equal(receipt.transition, 'navigation');
  assert.equal(receipt.readiness, 'ready');
  assert.ok(elapsed >= 170);
});

test('runProgram stops with documentChanged when mid-program navigation invalidates remaining refs', async () => {
  const { transport } = createEngineMockTransport({
    urlAfterClick: 'https://app.example.com/step2',
    emitNavOnClick: true,
    navDelayMs: 50,
  });
  const engine = new BrowserCoreEngine(transport);

  const res = await engine.runProgram(1, [
    { kind: 'click', ref: 'e1', motionProfile: 'instant' },
    { kind: 'fill', ref: 'e2', value: 'ShouldNotRunOnOldRef' },
  ]);

  assert.equal(res.endedBy, 'documentChanged');
  assert.equal(res.completedSteps, 1);
  assert.equal(res.finalObservation?.url, 'https://app.example.com/step2');
});

test('waitForUserResume blocks until userResumed fires and returns fresh observation', async () => {
  const { transport, hostCalls, emitUserResumed } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);

  setTimeout(() => {
    emitUserResumed(1, 'button');
  }, 60);

  const receipt = await engine.waitForUserResume(1, {
    requireUserAction: true,
    prompt: 'Solve CAPTCHA then click Give Control Back',
    timeoutMs: 2000,
  });

  assert.equal(receipt.kind, 'finished');
  assert.equal(receipt.action, 'waitForResume');
  assert.equal(receipt.changed, true);
  assert.equal(receipt.reason, 'button');
  assert.ok(receipt.observation);
  assert.ok(
    hostCalls.some(
      (c) => c.method === 'overlay.state' && c.params.mode === 'user_control',
    ),
  );
});

test('click with requireApproval respects user approval and denial', async () => {
  const { transport, hostCalls, emitApprovalDecision } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  // 1. Deny
  const denyPromise = engine.click(1, {
    ref: 'e1',
    motionProfile: 'instant',
    requireApproval: true,
    approvalPrompt: 'Confirm submit?',
  });
  await new Promise((r) => setTimeout(r, 20));
  const req1 = hostCalls.find((c) => c.method === 'overlay.requestApproval');
  assert.ok(req1);
  emitApprovalDecision(1, String(req1.params.approvalId), false);
  const denied = await denyPromise;
  assert.equal(denied.kind, 'approvalRequired');
  assert.equal(denied.reason, 'user_denied');

  // 2. Approve
  const approvePromise = engine.click(1, {
    ref: 'e1',
    motionProfile: 'instant',
    requireApproval: true,
    approvalPrompt: 'Confirm submit?',
  });
  await new Promise((r) => setTimeout(r, 20));
  const reqs = hostCalls.filter((c) => c.method === 'overlay.requestApproval');
  const req2 = reqs[reqs.length - 1];
  emitApprovalDecision(1, String(req2.params.approvalId), true);
  const approved = await approvePromise;
  assert.equal(approved.kind, 'finished');
});

test('uploadFiles calls DOM.setFileInputFiles and returns receipt', async () => {
  const { transport, cdpCalls } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const receipt = await engine.uploadFiles(1, {
    ref: 'e1',
    files: ['/tmp/visa-photo.jpg'],
    observeAfter: false,
  });

  assert.equal(receipt.kind, 'finished');
  assert.equal(receipt.action, 'upload');
  assert.equal(receipt.observedValue, '/tmp/visa-photo.jpg');
  const setCall = cdpCalls.find((c) => c.method === 'DOM.setFileInputFiles');
  assert.ok(setCall);
  assert.deepEqual(setCall.params?.files, ['/tmp/visa-photo.jpg']);
});

test('runProgram stops with newTabOpened when _blank click leaves subsequent steps', async () => {
  const { transport } = createEngineMockTransport({ blankTargetClick: true });
  const engine = new BrowserCoreEngine(transport);

  const res = await engine.runProgram(1, [
    { kind: 'click', ref: 'e1', motionProfile: 'instant' },
    { kind: 'fill', ref: 'e2', value: 'ShouldNotRunInOldTab' },
  ]);

  assert.equal(res.endedBy, 'newTabOpened');
  assert.equal(res.completedSteps, 1);
  assert.equal(res.stepReceipts[0]?.openedNewTab, true);
});

test('click reports changed: false on no-effect click and escalates to userActionRequired on consecutive no-effect clicks', async () => {
  const { transport } = createEngineMockTransport({
    clickStateSignatures: ['s1', 's1', 's1', 's1', 's1', 's2'],
  });
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const first = await engine.click(1, { ref: 'e1', motionProfile: 'instant' });
  assert.equal(first.kind, 'finished');
  assert.equal(first.changed, false);
  assert.equal(first.reason, 'no_effect');
  assert.equal(first.userActionRequired, undefined);

  const second = await engine.click(1, { ref: 'e1', motionProfile: 'instant' });
  assert.equal(second.kind, 'finished');
  assert.equal(second.changed, false);
  assert.equal(second.userActionRequired, true);
  assert.equal(second.reason, 'possible_native_dialog_blocking');

  const third = await engine.click(1, { ref: 'e1', motionProfile: 'instant' });
  assert.equal(third.kind, 'finished');
  assert.equal(third.changed, true);
  assert.equal(third.userActionRequired, undefined);
});

test('FedCm.dialogShown surfaces nativeDialog signal in observe and userActionRequired in click, then clears on dialogClosed', async () => {
  const { transport, emitCdpEvent } = createEngineMockTransport({
    clickStateSignatures: ['s1', 's1'],
  });
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  emitCdpEvent(1, 'FedCm.dialogShown', {
    dialogId: 'dlg-1',
    dialogType: 'AccountChooser',
    title: 'Sign in to example.com',
    subtitle: 'user@example.com',
  });

  const obsWithDialog = await engine.observe(1);
  const signal = obsWithDialog.signals.find((s) => s.kind === 'nativeDialog');
  assert.ok(signal);
  assert.match(signal.detail ?? '', /AccountChooser/);
  assert.match(signal.detail ?? '', /Sign in to example\.com/);

  const clickReceipt = await engine.click(1, { ref: 'e1', motionProfile: 'instant' });
  assert.equal(clickReceipt.kind, 'finished');
  assert.equal(clickReceipt.userActionRequired, true);
  assert.equal(clickReceipt.reason, 'native_dialog_blocking');
  assert.equal(clickReceipt.nativeDialog?.dialogId, 'dlg-1');

  emitCdpEvent(1, 'FedCm.dialogClosed', { dialogId: 'dlg-1' });
  const obsCleared = await engine.observe(1);
  assert.equal(
    obsCleared.signals.some((s) => s.kind === 'nativeDialog'),
    false,
  );
});
