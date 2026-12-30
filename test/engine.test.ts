import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { CdpEventListener, CdpTransport } from '../src/core/cdp.js';
import { BrowserCoreEngine } from '../src/core/engine.js';
import { clickAtPoint, dragPointerPath, hoverAtPoint } from '../src/core/input.js';
import { TabLifecycleTracker } from '../src/core/settlement.js';

function createEngineMockTransport(opts: {
  urlAfterClick?: string;
  obscuredOnClick?: boolean;
  botCheckAfterClick?: boolean;
  emitNavOnClick?: boolean;
  navDelayMs?: number;
  blankTargetClick?: boolean;
  clickStateSignatures?: string[];
  uploadProbeMode?: 'direct' | 'associatedInput' | 'none';
  uploadMultiple?: boolean;
  emitFileChooserOnClick?: { backendNodeId: number; mode?: string };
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
        if (fn.includes('isFileInput')) {
          const mode = opts.uploadProbeMode ?? 'direct';
          if (params?.returnByValue === false) {
            return { result: { objectId: 'obj-assoc-file' } } as never;
          }
          return {
            result: {
              value: {
                mode,
                multiple: opts.uploadMultiple ?? true,
              },
            },
          } as never;
        }
        return { result: { value: { value: 'Alice', contentEditable: false } } } as never;
      }
      if (method === 'Page.setInterceptFileChooserDialog') {
        return {} as never;
      }
      if (method === 'DOM.setFileInputFiles') {
        return {} as never;
      }
      if (method === 'Input.dispatchMouseEvent') {
        if (params?.type === 'mouseReleased' && !clicked) {
          clicked = true;
          if (opts.emitFileChooserOnClick) {
            const chooser = opts.emitFileChooserOnClick;
            setTimeout(() => {
              emitCdpEvent(1, 'Page.fileChooserOpened', {
                backendNodeId: chooser.backendNodeId,
                mode: chooser.mode ?? 'selectSingle',
              });
            }, 20);
          }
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

test('click snapshot tracks checked and aria toggle attributes so custom checkbox clicks report changed: true', async () => {
  const { transport, cdpCalls } = createEngineMockTransport({
    clickStateSignatures: ['FORM:cb1::checkbox::0::::|0', 'FORM:cb1::checkbox::1:true:::|1'],
  });
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const res = await engine.click(1, { ref: 'e1', motionProfile: 'instant' });
  assert.equal(res.kind, 'finished');
  assert.equal(res.changed, true);
  assert.equal(res.userActionRequired, undefined);

  const stateProbe = cdpCalls.find(
    (c) =>
      c.method === 'Runtime.evaluate' &&
      String(c.params?.expression ?? '').includes('__batonClickState'),
  );
  const expr = String(stateProbe?.params?.expression ?? '');
  assert.match(expr, /aria-checked/);
  assert.match(expr, /input:checked/);
});

test('uploadFiles supports associatedInput mode via ancestor/sibling hidden file input', async () => {
  const { transport, cdpCalls } = createEngineMockTransport({
    uploadProbeMode: 'associatedInput',
    uploadMultiple: true,
  });
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const res = await engine.uploadFiles(1, {
    ref: 'e1',
    files: ['/tmp/demo.zip'],
  });
  assert.equal(res.kind, 'finished');
  assert.equal(res.changed, true);
  const uploadCall = cdpCalls.find((c) => c.method === 'DOM.setFileInputFiles');
  assert.deepEqual(uploadCall?.params, {
    objectId: 'obj-assoc-file',
    files: ['/tmp/demo.zip'],
  });
});

test('uploadFiles falls back to Page.setInterceptFileChooserDialog chooser mode when no static file input is found', async () => {
  const { transport, cdpCalls } = createEngineMockTransport({
    uploadProbeMode: 'none',
    emitFileChooserOnClick: { backendNodeId: 777, mode: 'selectSingle' },
  });
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const res = await engine.uploadFiles(1, {
    ref: 'e1',
    files: ['/tmp/logo.png'],
  });
  assert.equal(res.kind, 'finished');
  assert.equal(res.changed, true);

  const interceptCalls = cdpCalls.filter(
    (c) => c.method === 'Page.setInterceptFileChooserDialog',
  );
  assert.equal(interceptCalls.length, 2);
  assert.equal(interceptCalls[0]?.params?.enabled, true);
  assert.equal(interceptCalls[1]?.params?.enabled, false);

  const uploadCall = cdpCalls.find((c) => c.method === 'DOM.setFileInputFiles');
  assert.deepEqual(uploadCall?.params, {
    backendNodeId: 777,
    files: ['/tmp/logo.png'],
  });
});

test('drag dispatches mousePressed -> mouseMoved (with buttons=1) -> mouseReleased', async () => {
  const { transport, cdpCalls } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const res = await engine.drag(1, {
    fromX: 100,
    fromY: 120,
    toX: 300,
    toY: 220,
    motionProfile: 'instant',
  });
  assert.equal(res.kind, 'finished');
  assert.equal(res.action, 'drag');
  assert.equal(res.changed, true);

  const mouseEvents = cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent');
  const pressedIdx = mouseEvents.findIndex((c) => c.params?.type === 'mousePressed');
  const releasedIdx = mouseEvents.findIndex((c) => c.params?.type === 'mouseReleased');
  assert.ok(pressedIdx >= 0);
  assert.ok(releasedIdx > pressedIdx + 1);
  assert.equal(mouseEvents[pressedIdx]?.params?.buttons, 1);
  assert.equal(mouseEvents[releasedIdx]?.params?.buttons, 0);

  const dragMoves = mouseEvents.slice(pressedIdx + 1, releasedIdx);
  assert.ok(dragMoves.length >= 2);
  for (const mv of dragMoves) {
    assert.equal(mv.params?.type, 'mouseMoved');
    assert.equal(mv.params?.buttons, 1);
  }
  assert.equal(dragMoves[dragMoves.length - 1]?.params?.x, 300);
  assert.equal(dragMoves[dragMoves.length - 1]?.params?.y, 220);
});

test('drag supports multi-point polyline paths', async () => {
  const { transport, cdpCalls } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const res = await engine.drag(1, {
    points: [
      { x: 50, y: 50 },
      { x: 150, y: 50 },
      { x: 150, y: 150 },
    ],
    motionProfile: 'instant',
  });
  assert.equal(res.kind, 'finished');
  assert.equal(res.observedValue, '50,50->150,150');

  const released = cdpCalls
    .filter((c) => c.method === 'Input.dispatchMouseEvent')
    .find((c) => c.params?.type === 'mouseReleased');
  assert.equal(released?.params?.x, 150);
  assert.equal(released?.params?.y, 150);
});

test('hover dispatches mouseMoved without pressing mouse button', async () => {
  const { transport, cdpCalls } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const resRef = await engine.hover(1, { ref: 'e1', motionProfile: 'instant' });
  assert.equal(resRef.kind, 'finished');
  assert.equal(resRef.action, 'hover');

  const resCoord = await engine.hover(1, { x: 420, y: 260, motionProfile: 'instant' });
  assert.equal(resCoord.kind, 'finished');
  assert.equal(resCoord.observedValue, '420,260');

  const mouseEvents = cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent');
  assert.ok(mouseEvents.length >= 2);
  assert.equal(
    mouseEvents.some((c) => c.params?.type === 'mousePressed'),
    false,
  );
});

test('fill supports focused canvas typing without ref and fillAt coordinates', async () => {
  const { transport, cdpCalls } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const resFocused = await engine.fill(1, { value: 'API Gateway' });
  assert.equal(resFocused.kind, 'finished');
  assert.equal(resFocused.observedValue, 'API Gateway');
  assert.ok(
    cdpCalls.some(
      (c) => c.method === 'Input.insertText' && c.params?.text === 'API Gateway',
    ),
  );

  const beforeLen = cdpCalls.length;
  const resAt = await engine.fill(1, { x: 200, y: 180, value: 'Database' });
  assert.equal(resAt.kind, 'finished');
  const slice = cdpCalls.slice(beforeLen);
  assert.ok(
    slice.some(
      (c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed',
    ),
  );
  assert.ok(
    slice.some(
      (c) => c.method === 'Input.insertText' && c.params?.text === 'Database',
    ),
  );
});

test('read supports page text/html and element text/value/checked/attribute with truncation', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('outerHTML')) {
        return { result: { value: '<html><body>Hello World</body></html>' } } as never;
      }
      if (expr.includes('innerText')) {
        return { result: { value: 'Hello World from page body' } } as never;
      }
    }
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration ?? '').includes('readKind')) {
      const args = (params?.arguments as Array<{ value?: string }> | undefined) ?? [];
      const readKind = args[0]?.value;
      if (readKind === 'value') return { result: { value: 'alice@example.com' } } as never;
      if (readKind === 'checked') return { result: { value: 'true' } } as never;
      if (readKind === 'attribute') return { result: { value: `attr:${args[1]?.value}` } } as never;
      return { result: { value: 'Element text content' } } as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);

  const pageText = await engine.read(1, { kind: 'text', maxChars: 11 });
  assert.equal(pageText.kind, 'finished');
  assert.equal(pageText.observedValue, 'Hello World');
  assert.equal(pageText.truncated, true);

  const pageHtml = await engine.read(1, { kind: 'html' });
  assert.equal(pageHtml.observedValue, '<html><body>Hello World</body></html>');
  assert.equal(pageHtml.truncated, false);

  const elVal = await engine.read(1, { ref: 'e1', kind: 'value' });
  assert.equal(elVal.observedValue, 'alice@example.com');

  const elChecked = await engine.read(1, { ref: 'e1', kind: 'checked' });
  assert.equal(elChecked.observedValue, 'true');

  const elAttr = await engine.read(1, { ref: 'e1', kind: 'attribute', attribute: 'href' });
  assert.equal(elAttr.observedValue, 'attr:href');
});

test('check is idempotent when already matching, toggles when differing, and refuses non-checkable', async () => {
  let state: { checkable: boolean; checked: boolean; disabled: boolean } = {
    checkable: true,
    checked: true,
    disabled: false,
  };
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  base.transport.send = async (tabId, method, params, sessionId) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (method === 'Runtime.callFunctionOn' && fn.includes('checkableRoles')) {
      return { result: { value: { ...state } } } as never;
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      state = { ...state, checked: !state.checked };
      return {} as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);

  const already = await engine.check(1, { ref: 'e1', checked: true, observeAfter: false });
  assert.equal(already.kind, 'finished');
  assert.equal(already.changed, false);
  assert.equal(already.alreadyApplied, true);
  assert.equal(already.observedValue, 'true');
  assert.equal(
    base.cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent'),
    false,
  );

  const toggled = await engine.check(1, { ref: 'e1', checked: false, observeAfter: false });
  assert.equal(toggled.kind, 'finished');
  assert.equal(toggled.changed, true);
  assert.equal(toggled.alreadyApplied, false);
  assert.equal(toggled.observedValue, 'false');

  state = { checkable: false, checked: false, disabled: false };
  const refused = await engine.check(1, { ref: 'e1', checked: true, observeAfter: false });
  assert.equal(refused.kind, 'actionRefused');
  assert.equal(refused.reason, 'not_checkable');
});

test('capturePdf calls Page.printToPDF and returns base64 and byte length', async () => {
  const pdfPayload = Buffer.from('%PDF-1.4 test content').toString('base64');
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Page.printToPDF') {
      base.cdpCalls.push({ method, params });
      return { data: pdfPayload } as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  const res = await engine.capturePdf(1, { printBackground: false, preferCssPageSize: true });
  assert.equal(res.mimeType, 'application/pdf');
  assert.equal(res.base64, pdfPayload);
  assert.equal(res.bytes, Buffer.from('%PDF-1.4 test content').byteLength);

  const call = base.cdpCalls.find((c) => c.method === 'Page.printToPDF');
  assert.ok(call);
  assert.equal(call.params?.printBackground, false);
  assert.equal(call.params?.preferCSSPageSize, true);
});

test('download captures Page.downloadWillBegin data URL and times out with no_download', async () => {
  const dataUrl = `data:text/plain;base64,${Buffer.from('hello file').toString('base64')}`;
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('__batonDlResult')) {
      return { result: { value: null } } as never;
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      setTimeout(() => {
        base.emitCdpEvent(1, 'Page.downloadWillBegin', {
          url: dataUrl,
          suggestedFilename: 'report.txt',
        });
      }, 20);
      return {} as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);

  const dl = await engine.download(1, { ref: 'e1', timeoutMs: 2000 });
  assert.equal(dl.receipt.kind, 'finished');
  assert.equal(dl.suggestedFilename, 'report.txt');
  assert.equal(Buffer.from(dl.base64 ?? '', 'base64').toString('utf8'), 'hello file');
  assert.equal(dl.receipt.bytes, Buffer.from('hello file').byteLength);

  const base2 = createEngineMockTransport({});
  const origSend2 = base2.transport.send.bind(base2.transport);
  base2.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('__batonDlResult')) {
      return { result: { value: null } } as never;
    }
    return origSend2(tabId, method, params, sessionId);
  };
  const engine2 = new BrowserCoreEngine(base2.transport);
  await engine2.observe(1);
  const timedOut = await engine2.download(1, { ref: 'e1', timeoutMs: 180 });
  assert.equal(timedOut.receipt.kind, 'failed');
  assert.equal(timedOut.receipt.reason, 'no_download');
});

test('uploadFiles falls back to DragEvent drop-carrier when no file input or chooser exists', async () => {
  const base = createEngineMockTransport({ uploadProbeMode: 'none' });
  const origSend = base.transport.send.bind(base.transport);
  let releasedCarrier = false;
  let dispatchedDrop = false;
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (
      method === 'Runtime.callFunctionOn' &&
      String(params?.functionDeclaration ?? '').includes("createElement('input')")
    ) {
      return { result: { objectId: 'obj-carrier-1' } } as never;
    }
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration ?? '').includes('DataTransfer')) {
      dispatchedDrop = true;
      return { result: { value: { status: 'dropped', count: 1 } } } as never;
    }
    if (method === 'Runtime.releaseObject' && params?.objectId === 'obj-carrier-1') {
      releasedCarrier = true;
      return {} as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.uploadFiles(1, {
    ref: 'e1',
    files: ['/tmp/diagram.png'],
    observeAfter: false,
  });
  assert.equal(res.kind, 'finished');
  assert.equal(dispatchedDrop, true);
  assert.equal(releasedCarrier, true);
  assert.ok(
    base.cdpCalls.some(
      (c) =>
        c.method === 'DOM.setFileInputFiles' &&
        c.params?.objectId === 'obj-carrier-1',
    ),
  );
});

test('scroll supports edge top and bottom jumps', async () => {
  const { transport, cdpCalls } = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(transport);
  await engine.observe(1);

  const topRes = await engine.scroll(1, { edge: 'top', observeAfter: false });
  assert.equal(topRes.kind, 'finished');
  const bottomRes = await engine.scroll(1, { edge: 'bottom', observeAfter: false });
  assert.equal(bottomRes.kind, 'finished');

  assert.ok(
    cdpCalls.some(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params?.expression ?? '').includes('top: 0'),
    ),
  );
  assert.ok(
    cdpCalls.some(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params?.expression ?? '').includes('scrollHeight'),
    ),
  );
});

test('runProgram executes check, read, and navigate steps', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  base.transport.send = async (tabId, method, params, sessionId) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (method === 'Runtime.callFunctionOn' && fn.includes('checkableRoles')) {
      return { result: { value: { checkable: true, checked: true, disabled: false } } } as never;
    }
    if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('innerText')) {
      return { result: { value: 'Program body text' } } as never;
    }
    if (method === 'Page.navigate') {
      base.cdpCalls.push({ method, params });
      return { frameId: 'main' } as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  const res = await engine.runProgram(1, [
    { kind: 'check', ref: 'e1', checked: true },
    { kind: 'read', readKind: 'text', maxChars: 12 },
    { kind: 'navigate', url: 'https://app.example.com/next' },
  ]);

  assert.equal(res.endedBy, 'completed');
  assert.equal(res.completedSteps, 3);
  assert.equal(res.stepReceipts[0]?.alreadyApplied, true);
  assert.equal(res.stepReceipts[1]?.observedValue, 'Program body');
  assert.equal(res.stepReceipts[2]?.action, 'navigate');
});

test('uploadFiles falls back to chunked DataTransfer+File script when DOM.setFileInputFiles throws Not allowed', async () => {
  const tmpFile = path.join(os.tmpdir(), `baton-upload-test-${Date.now()}.txt`);
  await fs.writeFile(tmpFile, 'hello baton upload');
  try {
    const base = createEngineMockTransport({ uploadProbeMode: 'direct' });
    const origSend = base.transport.send.bind(base.transport);
    const scriptSteps: string[] = [];
    base.transport.send = async (tabId, method, params, sessionId) => {
      if (method === 'DOM.setFileInputFiles') {
        throw new Error('{"code":-32000,"message":"Not allowed"}');
      }
      if (
        method === 'Runtime.callFunctionOn' &&
        String(params?.functionDeclaration ?? '').includes('__batonUploadFiles')
      ) {
        const args = (params?.arguments as Array<{ value?: unknown }> | undefined) ?? [];
        const step = String(args[1]?.value ?? '');
        scriptSteps.push(step);
        if (step === 'stage') return { result: { value: { status: 'staged' } } } as never;
        if (step === 'assign') return { result: { value: { status: 'assigned', count: 1 } } } as never;
        return { result: { value: { status: 'discarded' } } } as never;
      }
      return origSend(tabId, method, params, sessionId);
    };

    const engine = new BrowserCoreEngine(base.transport);
    await engine.observe(1);
    const receipt = await engine.uploadFiles(1, {
      ref: 'e1',
      files: [tmpFile],
      observeAfter: false,
    });
    assert.equal(receipt.kind, 'finished');
    assert.ok(scriptSteps.includes('stage'));
    assert.ok(scriptSteps.includes('assign'));
    assert.ok(scriptSteps.includes('discard'));
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
});

test('fill without ref with clear=true sends selectAll command, calls select(), and reads back actual value', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let activeReadCalls = 0;
  let calledSelect = false;
  base.transport.send = async (tabId, method, params, sessionId) => {
    base.cdpCalls.push({ method, params });
    const expr = String(params?.expression ?? '');
    if (method === 'Runtime.evaluate' && expr.includes('el.select()')) {
      calledSelect = true;
      return { result: { value: true } } as never;
    }
    if (method === 'Runtime.evaluate' && expr.includes('hasValue')) {
      activeReadCalls++;
      return {
        result: {
          value: {
            hasValue: true,
            value: activeReadCalls === 1 ? '67890' : '678998765',
          },
        },
      } as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const receipt = await engine.fill(1, {
    x: 200,
    y: 180,
    value: '98765',
    clear: true,
    observeAfter: false,
  });

  assert.equal(calledSelect, true);
  assert.ok(
    base.cdpCalls.some(
      (c) =>
        c.method === 'Input.dispatchKeyEvent' &&
        Array.isArray(c.params?.commands) &&
        (c.params.commands as string[]).includes('selectAll'),
    ),
  );
  // Must return actual read-back DOM value rather than blindly echoing requested value
  assert.equal(receipt.observedValue, '678998765');
  assert.equal(receipt.changed, true);
});

test('runProgram refreshes finalObservation after trailing scroll.edge step', async () => {
  let scrollY = 0;
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (
      method === 'Runtime.evaluate' &&
      String(params?.expression ?? '').includes('window.scrollTo')
    ) {
      scrollY = 24015;
      return { result: { value: scrollY } } as never;
    }
    if (method === 'Page.getLayoutMetrics') {
      return {
        cssVisualViewport: {
          pageX: 0,
          pageY: scrollY,
          clientWidth: 1280,
          clientHeight: 800,
          scale: 1,
        },
        cssContentSize: { width: 1280, height: 24815 },
      } as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  const res = await engine.runProgram(1, [{ kind: 'scroll', edge: 'bottom' }]);
  assert.equal(res.endedBy, 'completed');
  assert.equal(res.finalObservation?.viewport.scrollY, 24015);
});

test('fill refuses readOnly/disabled elements and resolves inner effectiveObjectId for wrappers', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let mode: 'readonly' | 'wrapper' = 'readonly';
  const selectObjectIds: string[] = [];
  let releasedInner = false;

  base.transport.send = async (tabId, method, params, sessionId) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (method === 'Runtime.callFunctionOn' && fn.includes('RESOLVE_FIELD_BODY'.toLowerCase()) === false && fn.includes('iframe_not_editable')) {
      if (mode === 'readonly') {
        return {
          result: {
            value: {
              valid: true,
              editable: false,
              reason: 'element_readonly',
              contentEditable: false,
              resolvedViaWrapper: false,
            },
          },
        } as never;
      }
      return {
        result: {
          value: {
            valid: true,
            editable: true,
            value: 'old',
            contentEditable: false,
            resolvedViaWrapper: true,
          },
        },
      } as never;
    }
    if (method === 'Runtime.callFunctionOn' && params?.returnByValue === false && fn.includes('resolved.__iframe')) {
      return { result: { objectId: 'obj-inner-input' } } as never;
    }
    if (method === 'Runtime.callFunctionOn' && fn.includes('this.select()')) {
      selectObjectIds.push(String(params?.objectId ?? ''));
      return { result: { value: true } } as never;
    }
    if (method === 'Runtime.releaseObject' && params?.objectId === 'obj-inner-input') {
      releasedInner = true;
      return {} as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);

  const refused = await engine.fill(1, { ref: 'e2', value: 'blocked', observeAfter: false });
  assert.equal(refused.kind, 'actionRefused');
  assert.equal(refused.reason, 'element_readonly');

  mode = 'wrapper';
  const ok = await engine.fill(1, { ref: 'e2', value: 'new', clear: true, observeAfter: false });
  assert.equal(ok.kind, 'finished');
  assert.ok(selectObjectIds.includes('obj-inner-input'));
  assert.equal(releasedInner, true);
});

test('hover allows disabled elements while click still refuses them', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  base.transport.send = async (tabId, method, params, sessionId) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (method === 'Runtime.callFunctionOn' && fn.includes('allowDisabled')) {
      const args = (params?.arguments as Array<{ value?: boolean }> | undefined) ?? [];
      const allowDisabled = Boolean(args[0]?.value);
      return {
        result: {
          value: allowDisabled ? { ok: true } : { ok: false, reason: 'element_disabled' },
        },
      } as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);

  const hoverRes = await engine.hover(1, { ref: 'e1', motionProfile: 'instant', observeAfter: false });
  assert.equal(hoverRes.kind, 'finished');

  const clickRes = await engine.click(1, { ref: 'e1', motionProfile: 'instant', observeAfter: false });
  assert.equal(clickRes.kind, 'actionRefused');
  assert.equal(clickRes.reason, 'element_disabled');
});

test('uploadFiles drop fallback refuses non-dropzones when wantsDrop returns ignored', async () => {
  const base = createEngineMockTransport({ uploadProbeMode: 'none' });
  const origSend = base.transport.send.bind(base.transport);
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (
      method === 'Runtime.callFunctionOn' &&
      String(params?.functionDeclaration ?? '').includes("createElement('input')")
    ) {
      return { result: { objectId: 'obj-carrier-ignored' } } as never;
    }
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration ?? '').includes('wantsDrop')) {
      return { result: { value: { status: 'ignored', count: 0 } } } as never;
    }
    if (method === 'Runtime.releaseObject') {
      return {} as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.uploadFiles(1, {
    ref: 'e1',
    files: ['/tmp/not-a-dropzone.txt'],
    observeAfter: false,
  });
  assert.equal(res.kind, 'actionRefused');
  assert.equal(res.reason, 'not_file_input');
});

test('download injects composedPath, navigation listener, and inline data URL decoder', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let capturedInstallScript = '';
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('__batonDlCapture') && expr.includes('onClick')) {
        capturedInstallScript = expr;
        return { result: { value: null } } as never;
      }
      if (expr.includes('__batonDlResult')) {
        return { result: { value: null } } as never;
      }
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  await engine.download(1, { ref: 'e1', timeoutMs: 120 });

  assert.ok(capturedInstallScript.includes('composedPath'));
  assert.ok(capturedInstallScript.includes("addEventListener('navigate', onNavigate)"));
  assert.ok(capturedInstallScript.includes('decodeDataUrl'));
  assert.ok(capturedInstallScript.includes('origRevokeObjectURL'));
  assert.ok(capturedInstallScript.includes('URL.revokeObjectURL = origRevokeObjectURL'));
});

test('download waits for delayed blob result after Page.downloadWillBegin, falls back to blob fetch, and fails on unreadable bytes', async () => {
  const payload = JSON.stringify({ ok: true, source: 'offdom-blob' });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64');

  // Case 1: Page.downloadWillBegin fires before __batonDlResult resolves
  const base1 = createEngineMockTransport({});
  const origSend1 = base1.transport.send.bind(base1.transport);
  let pollCount = 0;
  base1.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate' && String(params?.expression ?? '') === 'window.__batonDlResult || null') {
      pollCount += 1;
      if (pollCount >= 2) {
        return {
          result: {
            value: {
              url: 'blob:http://127.0.0.1:18765/delayed-1',
              suggestedFilename: 'offdom.json',
              base64: payloadB64,
            },
          },
        } as never;
      }
      return { result: { value: null } } as never;
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      setTimeout(() => {
        base1.emitCdpEvent(1, 'Page.downloadWillBegin', {
          url: 'blob:http://127.0.0.1:18765/delayed-1',
          suggestedFilename: 'fallback.json',
        });
      }, 15);
      return {} as never;
    }
    return origSend1(tabId, method, params, sessionId);
  };

  const engine1 = new BrowserCoreEngine(base1.transport);
  await engine1.observe(1);
  const delayedRes = await engine1.download(1, { ref: 'e1', timeoutMs: 2000 });
  assert.equal(delayedRes.receipt.kind, 'finished');
  assert.equal(delayedRes.suggestedFilename, 'offdom.json');
  assert.equal(delayedRes.receipt.bytes, Buffer.from(payload, 'utf8').byteLength);
  assert.equal(Buffer.from(delayedRes.base64 ?? '', 'base64').toString('utf8'), payload);
  assert.ok(pollCount >= 2);

  // Case 2: __batonDlResult stays null for blob: URL, falls back to page-context fetch(blobUrl)
  const base2 = createEngineMockTransport({});
  const origSend2 = base2.transport.send.bind(base2.transport);
  let fetchedBlob = false;
  base2.transport.send = async (tabId, method, params, sessionId) => {
    const expr = String(params?.expression ?? '');
    if (method === 'Runtime.evaluate' && expr === 'window.__batonDlResult || null') {
      return { result: { value: null } } as never;
    }
    if (method === 'Runtime.evaluate' && expr.includes('fetch(u, { credentials')) {
      assert.ok(expr.includes('blob:http://127.0.0.1:18765/fallback-2'));
      fetchedBlob = true;
      return { result: { value: payloadB64 } } as never;
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      setTimeout(() => {
        base2.emitCdpEvent(1, 'Page.downloadWillBegin', {
          url: 'blob:http://127.0.0.1:18765/fallback-2',
          suggestedFilename: 'fallback2.json',
        });
      }, 15);
      return {} as never;
    }
    return origSend2(tabId, method, params, sessionId);
  };

  const engine2 = new BrowserCoreEngine(base2.transport);
  await engine2.observe(1);
  const fallbackRes = await engine2.download(1, { ref: 'e1', timeoutMs: 2000 });
  assert.equal(fetchedBlob, true);
  assert.equal(fallbackRes.receipt.kind, 'finished');
  assert.equal(fallbackRes.receipt.bytes, Buffer.from(payload, 'utf8').byteLength);
  assert.equal(Buffer.from(fallbackRes.base64 ?? '', 'base64').toString('utf8'), payload);

  // Case 3: fetch returns null -> download fails with download_unreadable (no hollow finished)
  const base3 = createEngineMockTransport({});
  const origSend3 = base3.transport.send.bind(base3.transport);
  base3.transport.send = async (tabId, method, params, sessionId) => {
    const expr = String(params?.expression ?? '');
    if (method === 'Runtime.evaluate' && expr === 'window.__batonDlResult || null') {
      return { result: { value: null } } as never;
    }
    if (method === 'Runtime.evaluate' && expr.includes('fetch(u, { credentials')) {
      return { result: { value: null } } as never;
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      setTimeout(() => {
        base3.emitCdpEvent(1, 'Page.downloadWillBegin', {
          url: 'https://app.example.com/missing.bin',
          suggestedFilename: 'missing.bin',
        });
      }, 15);
      return {} as never;
    }
    return origSend3(tabId, method, params, sessionId);
  };

  const engine3 = new BrowserCoreEngine(base3.transport);
  await engine3.observe(1);
  const unreadableRes = await engine3.download(1, { ref: 'e1', timeoutMs: 1000 });
  assert.equal(unreadableRes.receipt.kind, 'failed');
  assert.equal(unreadableRes.receipt.reason, 'download_unreadable');
  assert.equal(unreadableRes.base64, undefined);
});

test('evalInPage awaits async IIFE/Promise expressions and respects small maxChars truncation', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let capturedExpr = '';
  let capturedFnDecl = '';
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('__safeSerialize')) {
      capturedExpr = String(params?.expression ?? '');
      // Actually execute the generated wrapper expression to prove async IIFE awaits
      const evaluated = await (0, eval)(capturedExpr);
      return { result: { value: evaluated } } as never;
    }
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration ?? '').includes('__safeSerialize')) {
      capturedFnDecl = String(params?.functionDeclaration ?? '');
      const fn = new Function(`return (${capturedFnDecl})`)();
      const evaluated = await fn.call({ id: 'el-1' });
      return { result: { value: evaluated } } as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);

  const iifeRes = await engine.evalInPage(1, {
    expression: '(async () => { await Promise.resolve(); return { ok: true, sum: 5 }; })()',
  });
  assert.equal(iifeRes.ok, true);
  assert.equal(iifeRes.type, 'object');
  assert.equal(iifeRes.value, '{"ok":true,"sum":5}');
  assert.ok(capturedExpr.includes("await (typeof __fn === 'function' ? __fn() : __fn)"));

  const refIifeRes = await engine.evalInPage(1, {
    ref: 'e1',
    expression: '(async () => { await Promise.resolve(); return { ok: true, ref: true }; })()',
  });
  assert.equal(refIifeRes.ok, true);
  assert.equal(refIifeRes.value, '{"ok":true,"ref":true}');
  assert.ok(capturedFnDecl.includes("await (typeof __fn === 'function' ? __fn(this) : __fn)"));

  const truncRes = await engine.evalInPage(1, {
    expression: "'A'.repeat(100)",
    maxChars: 20,
  });
  assert.equal(truncRes.ok, true);
  assert.equal(truncRes.truncated, true);
  assert.ok(truncRes.value?.startsWith(`${'A'.repeat(20)}\n… (truncated at 20 of 100 chars)`));
});

test('capture divides scale by devicePixelRatio on Retina screens so physical pixels stay <= maxDimension', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let capturedClip: { width: number; height: number; scale: number } | undefined;
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('devicePixelRatio')) {
      return { result: { value: 2 } } as never;
    }
    if (method === 'Page.getLayoutMetrics') {
      return {
        cssVisualViewport: {
          pageX: 0,
          pageY: 0,
          clientWidth: 1392,
          clientHeight: 693,
        },
        cssContentSize: { width: 1392, height: 1800 },
      } as never;
    }
    if (method === 'Page.captureScreenshot') {
      capturedClip = params?.clip as { width: number; height: number; scale: number } | undefined;
      return { data: Buffer.from('synthetic-jpeg').toString('base64') } as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  const res = await engine.capture(1, {
    format: 'jpeg',
    quality: 80,
    maxDimension: 1568,
    redactPasswords: false,
  });
  assert.ok(capturedClip);
  const expectedScale = 1568 / (1392 * 2);
  assert.ok(Math.abs(capturedClip.scale - expectedScale) < 0.0001);
  assert.equal(res.mimeType, 'image/jpeg');
  assert.equal(res.width, 1568);
  assert.ok((res.height ?? 0) <= 1568);
});

test('uploadFiles restricts upward sibling traversal to interactive triggers and stops at container boundaries', async () => {
  const base = createEngineMockTransport({ uploadProbeMode: 'direct' });
  const origSend = base.transport.send.bind(base.transport);
  let probeScript = '';
  base.transport.send = async (tabId, method, params, sessionId) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (method === 'Runtime.callFunctionOn' && fn.includes('isInteractiveTrigger')) {
      probeScript = fn;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.uploadFiles(1, {
    ref: 'e1',
    files: ['/tmp/sample.txt'],
    observeAfter: false,
  });
  assert.equal(res.kind, 'finished');
  assert.ok(probeScript.includes('isInteractiveTrigger'));
  assert.ok(!probeScript.includes("'FORM'"));
  assert.ok(probeScript.includes('this.labels && this.labels[0]'));
  assert.ok(probeScript.includes("'SECTION'"));
  assert.ok(probeScript.includes("'MAIN'"));
});

test('uploadFiles supports viewport (x, y) targeting for bare dropzones without AXTree ref', async () => {
  const base = createEngineMockTransport({ uploadProbeMode: 'none' });
  const origSend = base.transport.send.bind(base.transport);
  let releasedHitObj = false;
  let usedElementFromPoint = false;
  base.transport.send = async (tabId, method, params, sessionId) => {
    const expr = String(params?.expression ?? '');
    const fnDecl = String(params?.functionDeclaration ?? '');
    if (
      method === 'Runtime.evaluate' &&
      expr.includes('elementFromPoint') &&
      expr.includes('contentDocument') &&
      expr.includes('shadowRoot')
    ) {
      usedElementFromPoint = true;
      return { result: { objectId: 'obj-coord-dropzone' } } as never;
    }
    if (method === 'Runtime.callFunctionOn' && fnDecl.includes("createElement('input')")) {
      return { result: { objectId: 'obj-carrier-coord' } } as never;
    }
    if (method === 'Runtime.callFunctionOn' && fnDecl.includes('wantsDrop')) {
      return { result: { value: { status: 'dropped', count: 1 } } } as never;
    }
    if (method === 'Runtime.releaseObject' && params?.objectId === 'obj-coord-dropzone') {
      releasedHitObj = true;
      return {} as never;
    }
    if (method === 'Runtime.releaseObject') {
      return {} as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  const res = await engine.uploadFiles(1, {
    x: 240,
    y: 420,
    files: ['/tmp/drop.txt'],
    observeAfter: false,
  });
  assert.equal(res.kind, 'finished');
  assert.equal(usedElementFromPoint, true);
  assert.equal(releasedHitObj, true);
});

test('download follows Page.windowOpen to popup tab download, installs formdata shadow listeners, and closes popup', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  const origHostCall = base.transport.hostCall.bind(base.transport);
  let emitEvent:
    | ((ev: { tabId: number; method: string; params?: Record<string, unknown> }) => void)
    | undefined;
  const origOnEvent = base.transport.onEvent?.bind(base.transport);
  base.transport.onEvent = (listener) => {
    emitEvent = listener;
    return origOnEvent ? origOnEvent(listener) : () => {};
  };

  let popupCreated = false;
  const attachedTabs: number[] = [];
  const closedTabs: number[] = [];
  const activatedTabs: number[] = [];
  let installExpr = '';
  let cleanupExpr = '';
  const payload = Buffer.from('popup-file-bytes').toString('base64');

  base.transport.hostCall = async (method, params) => {
    if (method === 'tabs.list') {
      const tabs = [{ tabId: 1, title: 'Main', url: 'https://example.com', active: true, attached: true }];
      if (popupCreated) {
        tabs.push({ tabId: 2, title: 'Popup', url: 'https://example.com/export', active: true, attached: false });
      }
      return tabs;
    }
    if (method === 'tabs.attach') {
      const id = Number((params as { tabId?: number })?.tabId);
      attachedTabs.push(id);
      if (id === 2) {
        setTimeout(() => {
          emitEvent?.({
            tabId: 2,
            method: 'Page.downloadWillBegin',
            params: { url: 'https://example.com/export.csv', suggestedFilename: 'export.csv' },
          });
        }, 10);
      }
      return {};
    }
    if (method === 'tabs.close') {
      closedTabs.push(Number((params as { tabId?: number })?.tabId));
      return {};
    }
    if (method === 'tabs.activate') {
      activatedTabs.push(Number((params as { tabId?: number })?.tabId));
      return {};
    }
    return origHostCall(method, params);
  };

  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('__batonDlFormSubmitted') && expr.includes('createTreeWalker')) {
        installExpr = expr;
        return {} as never;
      }
      if (expr.includes('__batonDlCapture.cleanup') && !expr.includes('createTreeWalker')) {
        cleanupExpr = expr;
        return {} as never;
      }
      if (expr.includes('window.__batonDlResult || null')) {
        return { result: { value: null } } as never;
      }
      if (expr.includes('Boolean(window.__batonDlFormSubmitted)')) {
        return { result: { value: false } } as never;
      }
      if (expr.includes('fetch(u, { credentials')) {
        assert.equal(tabId, 2);
        return { result: { value: payload } } as never;
      }
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      popupCreated = true;
      emitEvent?.({
        tabId: 1,
        method: 'Page.windowOpen',
        params: { url: 'https://example.com/export' },
      });
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.download(1, { ref: 'e1', timeoutMs: 3000 });

  assert.equal(res.receipt.kind, 'finished');
  assert.equal(res.suggestedFilename, 'export.csv');
  assert.equal(res.base64, payload);
  assert.ok(attachedTabs.includes(2));
  assert.ok(closedTabs.includes(2));
  assert.ok(activatedTabs.includes(1));
  assert.ok(installExpr.includes("'formdata'"));
  assert.ok(installExpr.includes('shadowRoot'));
  assert.ok(installExpr.includes('20000'));
  assert.ok(cleanupExpr.includes('delete window.__batonDlFormSubmitted'));
});

test('download falls back to Node fetch with CDP cookies on cross-origin failure and closes popup tab', async () => {
  let receivedCookie: string | undefined;
  let receivedReferer: string | undefined;
  const bodyText = 'cross-origin-payload-19b';
  const server = http.createServer((req, res) => {
    receivedCookie = req.headers.cookie;
    receivedReferer = req.headers.referer;
    res.writeHead(200, {
      'content-type': 'text/plain',
      'content-disposition': 'attachment; filename="cross_origin.txt"',
    });
    res.end(bodyText);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const fileUrl = `http://127.0.0.1:${address.port}/files/abc`;

  try {
    const base = createEngineMockTransport({});
    const origSend = base.transport.send.bind(base.transport);
    const origHostCall = base.transport.hostCall.bind(base.transport);
    let emitEvent:
      | ((ev: { tabId: number; method: string; params?: Record<string, unknown> }) => void)
      | undefined;
    const origOnEvent = base.transport.onEvent?.bind(base.transport);
    base.transport.onEvent = (listener) => {
      emitEvent = listener;
      return origOnEvent ? origOnEvent(listener) : () => {};
    };

    let popupCreated = false;
    const closedTabs: number[] = [];
    const activatedTabs: number[] = [];

    base.transport.hostCall = async (method, params) => {
      if (method === 'tabs.list') {
        const tabs = [{ tabId: 1, title: 'Main', url: 'https://app.example.com/demo', active: true, attached: true }];
        if (popupCreated) {
          tabs.push({ tabId: 9, title: 'Download', url: fileUrl, active: true, attached: false });
        }
        return tabs;
      }
      if (method === 'tabs.attach') {
        return {};
      }
      if (method === 'tabs.close') {
        closedTabs.push(Number((params as { tabId?: number })?.tabId));
        return {};
      }
      if (method === 'tabs.activate') {
        activatedTabs.push(Number((params as { tabId?: number })?.tabId));
        return {};
      }
      return origHostCall(method, params);
    };

    base.transport.send = async (tabId, method, params, sessionId) => {
      if (method === 'Network.getCookies') {
        return { cookies: [{ name: 'sid', value: 'token123' }] } as never;
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('fetch(u, { credentials')) {
          return { result: { value: null } } as never;
        }
        if (expr === 'location.href') {
          return { result: { value: 'https://app.example.com/demo' } } as never;
        }
        if (expr.includes('window.__batonDlResult || null')) {
          return { result: { value: null } } as never;
        }
        if (expr.includes('Boolean(window.__batonDlFormSubmitted)')) {
          return { result: { value: false } } as never;
        }
      }
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
        popupCreated = true;
        emitEvent?.({
          tabId: 1,
          method: 'Page.windowOpen',
          params: { url: fileUrl },
        });
      }
      return origSend(tabId, method, params, sessionId);
    };

    const engine = new BrowserCoreEngine(base.transport);
    await engine.observe(1);
    const res = await engine.download(1, { ref: 'e1', timeoutMs: 3000 });

    assert.equal(res.receipt.kind, 'finished');
    assert.equal(res.suggestedFilename, 'cross_origin.txt');
    assert.equal(Buffer.from(res.base64 ?? '', 'base64').toString('utf8'), bodyText);
    assert.equal(receivedCookie, 'sid=token123');
    assert.equal(receivedReferer, 'https://app.example.com/demo');
    assert.ok(closedTabs.includes(9));
    assert.ok(activatedTabs.includes(1));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('clickAtPoint and hoverAtPoint skip overlay.pointer when sessionId indicates an OOPIF child frame', async () => {
  const base = createEngineMockTransport({});
  await clickAtPoint(base.transport, 1, { x: 40, y: 20 }, { x: 0, y: 0 }, {
    motionProfile: 'instant',
    sessionId: 'child-oopif-session',
  });
  await hoverAtPoint(base.transport, 1, { x: 45, y: 25 }, { x: 0, y: 0 }, {
    motionProfile: 'instant',
    sessionId: 'child-oopif-session',
  });
  assert.equal(base.hostCalls.filter((c) => c.method === 'overlay.pointer').length, 0);

  await clickAtPoint(base.transport, 1, { x: 40, y: 20 }, { x: 0, y: 0 }, {
    motionProfile: 'instant',
  });
  await hoverAtPoint(base.transport, 1, { x: 45, y: 25 }, { x: 0, y: 0 }, {
    motionProfile: 'instant',
  });
  assert.equal(base.hostCalls.filter((c) => c.method === 'overlay.pointer').length, 2);
});

test('fill uses getComposedRanges for Shadow DOM contenteditable focus and falls back to execCommand selectAll', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let probeFnDecl = '';
  let clearFnDecl = '';
  let domFocusCalled = false;

  base.transport.send = async (tabId, method, params, sessionId) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (method === 'Runtime.callFunctionOn' && fn.includes('RESOLVE_FIELD_BODY') === false && fn.includes('getComposedRanges') && fn.includes('resolvedViaWrapper')) {
      probeFnDecl = fn;
      return {
        result: {
          value: {
            valid: true,
            editable: true,
            value: 'old',
            contentEditable: true,
            resolvedViaWrapper: false,
            focused: true,
          },
        },
      } as never;
    }
    if (method === 'Runtime.callFunctionOn' && fn.includes('execCommand')) {
      clearFnDecl = fn;
      return { result: { value: undefined } } as never;
    }
    if (method === 'DOM.focus') {
      domFocusCalled = true;
      return {} as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.fill(1, { ref: 'e1', value: 'new', clear: true });
  assert.equal(res.kind, 'finished');
  assert.equal(domFocusCalled, false);
  assert.ok(probeFnDecl.includes('getComposedRanges'));
  assert.ok(clearFnDecl.includes('execCommand'));

  // Execute probeFnDecl against a fake Shadow DOM contenteditable node
  const shadowRoot: Record<string, unknown> = { nodeType: 11, activeElement: null };
  const editableNode: Record<string, unknown> = {
    nodeType: 1,
    tagName: 'DIV',
    isContentEditable: true,
    parentElement: null,
    textContent: 'old',
    childNodes: [{ textContent: 'old' }],
    contains: (n: unknown) => n === editableNode,
    getRootNode: () => shadowRoot,
  };
  shadowRoot.host = {
    getRootNode: () => doc,
  };
  let passedRoots: unknown[] | undefined;
  const doc = {
    activeElement: shadowRoot.host,
    getSelection: () => ({
      rangeCount: 1,
      anchorNode: null,
      focusNode: null,
      getComposedRanges: (opts: { shadowRoots: unknown[] }) => {
        passedRoots = opts.shadowRoots;
        return [{ startContainer: editableNode, endContainer: editableNode }];
      },
    }),
  };
  editableNode.ownerDocument = doc;
  const probeFn = new Function(`return (${probeFnDecl})`)();
  const probeOut = probeFn.call(editableNode) as { focused: boolean; contentEditable: boolean };
  assert.equal(probeOut.contentEditable, true);
  assert.equal(probeOut.focused, true);
  assert.equal(passedRoots?.length, 1);
  assert.equal(passedRoots?.[0], shadowRoot);

  // Also verify root.activeElement detects focus directly inside the shadow root
  shadowRoot.activeElement = editableNode;
  const probeDirect = probeFn.call(editableNode) as { focused: boolean };
  assert.equal(probeDirect.focused, true);

  // Execute clearFnDecl and verify setBaseAndExtent is called, with execCommand fallback when selection stays outside
  let execCmd: string | undefined;
  let focusedEl = false;
  let baseAndExtentArgs: unknown[] | undefined;
  editableNode.focus = () => {
    focusedEl = true;
  };
  const clearDoc = {
    getSelection: () => ({
      rangeCount: 1,
      anchorNode: null,
      focusNode: null,
      setBaseAndExtent: (...args: unknown[]) => {
        baseAndExtentArgs = args;
      },
      getComposedRanges: () => [],
    }),
    execCommand: (cmd: string) => {
      execCmd = cmd;
    },
  };
  editableNode.ownerDocument = clearDoc;
  const clearFn = new Function(`return (${clearFnDecl})`)();
  clearFn.call(editableNode);
  assert.equal(focusedEl, true);
  assert.deepEqual(baseAndExtentArgs, [editableNode, 0, editableNode, 1]);
  assert.equal(execCmd, 'selectAll');
});

test('dragPointerPath skips overlay.pointer when sessionId indicates an OOPIF child frame', async () => {
  const base = createEngineMockTransport({});
  await dragPointerPath(
    base.transport,
    1,
    [
      { x: 10, y: 10 },
      { x: 80, y: 40 },
    ],
    { x: 0, y: 0 },
    { motionProfile: 'instant', sessionId: 'child-oopif-session' },
  );
  assert.equal(base.hostCalls.filter((c) => c.method === 'overlay.pointer').length, 0);
});

test('press forwards entry.sessionId to pressKeyChord for OOPIF targets', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  const keySessions: Array<string | undefined> = [];
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Input.dispatchKeyEvent') {
      keySessions.push(sessionId);
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  engine.refs.beginSnapshot(1, 0);
  engine.refs.register(1, {
    frameId: 'child-frame',
    sessionId: 'oopif-sess-1',
    backendNodeId: 99,
    role: 'textbox',
    name: 'Code',
  });

  const res = await engine.press(1, { ref: 'e1', key: 'Enter' });
  assert.equal(res.kind, 'finished');
  assert.ok(keySessions.length >= 2);
  assert.ok(keySessions.every((s) => s === 'oopif-sess-1'));
});

test('TabLifecycleTracker tracks navigatedWithinDocument, ignores subframe loading, and rejects thrown readyState eval', async () => {
  let emitEvent:
    | ((ev: { tabId: number; method: string; params?: Record<string, unknown> }) => void)
    | undefined;
  let evalThrows = true;
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent(listener) {
      emitEvent = listener;
      return () => {};
    },
    async hostCall() {
      return {};
    },
    async send(_tabId, method, params) {
      if (method === 'Runtime.evaluate' && params?.expression === 'document.readyState') {
        if (evalThrows) throw new Error('Execution context was destroyed');
        return { result: { value: 'complete' } } as never;
      }
      return {} as never;
    },
  };

  const tracker = new TabLifecycleTracker(transport);
  emitEvent?.({
    tabId: 5,
    method: 'Page.frameNavigated',
    params: { frame: { id: 'main-frame', url: 'https://example.com/' } },
  });
  const navAfterMain = tracker.getNavSeq(5);
  assert.equal(navAfterMain, 1);

  emitEvent?.({
    tabId: 5,
    method: 'Page.frameStoppedLoading',
    params: { frameId: 'sub-ad-frame' },
  });
  assert.equal(tracker.isLoading(5), true);

  emitEvent?.({
    tabId: 5,
    method: 'Page.frameStoppedLoading',
    params: { frameId: 'main-frame' },
  });
  assert.equal(tracker.isLoading(5), false);

  emitEvent?.({
    tabId: 5,
    method: 'Page.frameStartedLoading',
    params: { frameId: 'sub-ad-frame' },
  });
  assert.equal(tracker.isLoading(5), false);

  emitEvent?.({
    tabId: 5,
    method: 'Page.navigatedWithinDocument',
    params: { frameId: 'main-frame', url: 'https://example.com/#/step2' },
  });
  assert.equal(tracker.getNavSeq(5), 2);
  assert.equal(tracker.isLoading(5), false);

  const before = tracker.snapshotState(5);
  emitEvent?.({
    tabId: 5,
    method: 'Page.frameStartedLoading',
    params: { frameId: 'main-frame' },
  });
  setTimeout(() => {
    emitEvent?.({
      tabId: 5,
      method: 'Page.frameStoppedLoading',
      params: { frameId: 'main-frame' },
    });
  }, 20);
  const bounded = await tracker.waitForSettlement(5, before, {
    timeoutMs: 180,
    minWaitMs: 10,
  });
  assert.equal(bounded.readiness, 'bounded');

  evalThrows = false;
  emitEvent?.({
    tabId: 5,
    method: 'Page.frameStartedLoading',
    params: { frameId: 'main-frame' },
  });
  setTimeout(() => {
    emitEvent?.({
      tabId: 5,
      method: 'Page.frameStoppedLoading',
      params: { frameId: 'main-frame' },
    });
  }, 20);
  const ready = await tracker.waitForSettlement(5, before, {
    timeoutMs: 300,
    minWaitMs: 10,
  });
  assert.equal(ready.readiness, 'ready');
});

test('runProgram trips nativeDialog and stops with documentChanged when remaining drag uses refs', async () => {
  const base = createEngineMockTransport({ emitNavOnClick: true });
  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);

  const dragProg = await engine.runProgram(1, [
    { kind: 'click', ref: 'e1' },
    { kind: 'drag', fromRef: 'e1', toX: 200, toY: 200 },
  ]);
  assert.equal(dragProg.endedBy, 'documentChanged');

  const dlgBase = createEngineMockTransport({});
  const dlgEngine = new BrowserCoreEngine(dlgBase.transport);
  await dlgEngine.observe(1);
  dlgBase.emitCdpEvent(1, 'FedCm.dialogShown', {
    dialogId: 'd1',
    dialogType: 'fedcm',
    title: 'Sign in with Account',
  });
  const dlgProg = await dlgEngine.runProgram(1, [
    { kind: 'hover', ref: 'e1' },
    { kind: 'click', ref: 'e1' },
  ]);
  assert.equal(dlgProg.endedBy, 'nativeDialog');
});

test('download intercepts Fetch.requestPaused attachment via takeResponseBodyAsStream and aborts duplicate browser save', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let emitEvent:
    | ((ev: { tabId: number; method: string; params?: Record<string, unknown> }) => void)
    | undefined;
  const origOnEvent = base.transport.onEvent?.bind(base.transport);
  base.transport.onEvent = (listener) => {
    emitEvent = listener;
    return origOnEvent ? origOnEvent(listener) : () => {};
  };

  let fetchEnabled = false;
  let fetchDisabled = false;
  let failedReq = false;
  let ioClosed = false;
  let readCount = 0;
  const streamBytes = Buffer.from('post-export-csv-body');

  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Fetch.enable') {
      fetchEnabled = true;
      return {} as never;
    }
    if (method === 'Fetch.disable') {
      fetchDisabled = true;
      return {} as never;
    }
    if (method === 'Fetch.takeResponseBodyAsStream') {
      return { stream: 'stream-1' } as never;
    }
    if (method === 'IO.read') {
      readCount += 1;
      return {
        data: streamBytes.toString('base64'),
        base64Encoded: true,
        eof: true,
      } as never;
    }
    if (method === 'IO.close') {
      ioClosed = true;
      return {} as never;
    }
    if (method === 'Fetch.failRequest') {
      assert.equal(params?.errorReason, 'Aborted');
      failedReq = true;
      return {} as never;
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('window.__batonDlResult || null')) {
        return { result: { value: null } } as never;
      }
      if (expr.includes('Boolean(window.__batonDlFormSubmitted)')) {
        return { result: { value: false } } as never;
      }
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      setTimeout(() => {
        emitEvent?.({
          tabId: 1,
          method: 'Fetch.requestPaused',
          params: {
            requestId: 'req-42',
            request: { url: 'https://app.example.com/export' },
            responseStatusCode: 200,
            responseHeaders: [
              { name: 'Content-Disposition', value: 'attachment; filename="report.csv"' },
            ],
          },
        });
      }, 10);
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.download(1, { ref: 'e1', timeoutMs: 2000 });

  assert.equal(fetchEnabled, true);
  assert.equal(fetchDisabled, true);
  assert.equal(readCount, 1);
  assert.equal(ioClosed, true);
  assert.equal(failedReq, true);
  assert.equal(res.receipt.kind, 'finished');
  assert.equal(res.suggestedFilename, 'report.csv');
  assert.equal(Buffer.from(res.base64 ?? '', 'base64').toString('utf8'), streamBytes.toString('utf8'));
});

test('download percent-decodes ;base64 data URLs cleanly', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let emitEvent:
    | ((ev: { tabId: number; method: string; params?: Record<string, unknown> }) => void)
    | undefined;
  const origOnEvent = base.transport.onEvent?.bind(base.transport);
  base.transport.onEvent = (listener) => {
    emitEvent = listener;
    return origOnEvent ? origOnEvent(listener) : () => {};
  };

  const raw = 'hello+world/=';
  const b64 = Buffer.from(raw, 'utf8').toString('base64');
  const encodedDataUrl = `data:text/plain;base64,${b64.replace(/\+/g, '%2B').replace(/\//g, '%2F').replace(/=/g, '%3D')}`;

  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('window.__batonDlResult || null')) {
        return { result: { value: null } } as never;
      }
      if (expr.includes('Boolean(window.__batonDlFormSubmitted)')) {
        return { result: { value: false } } as never;
      }
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      emitEvent?.({
        tabId: 1,
        method: 'Page.downloadWillBegin',
        params: { url: encodedDataUrl, suggestedFilename: 'b64.txt' },
      });
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.download(1, { ref: 'e1', timeoutMs: 1000 });
  assert.equal(res.receipt.kind, 'finished');
  assert.equal(Buffer.from(res.base64 ?? '', 'base64').toString('utf8'), raw);
});

test('read redacts password inputs in html and value modes and handles multi-select values', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let htmlExpr = '';
  let readFnDecl = '';
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('cloneNode(true)')) {
        htmlExpr = expr;
        return { result: { value: '<input type="password" value="[redacted]">' } } as never;
      }
    }
    if (method === 'Runtime.callFunctionOn') {
      const fn = String(params?.functionDeclaration ?? '');
      if (fn.includes('readKind')) {
        readFnDecl = fn;
        return { result: { value: '[redacted]' } } as never;
      }
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const htmlRes = await engine.read(1, { kind: 'html' });
  assert.equal(htmlRes.observedValue, '<input type="password" value="[redacted]">');
  assert.ok(htmlExpr.includes("input[type=\"password\" i]"));

  const valRes = await engine.read(1, { ref: 'e1', kind: 'value' });
  assert.equal(valRes.observedValue, '[redacted]');
  assert.ok(readFnDecl.includes("'-webkit-text-security'"));
  assert.ok(readFnDecl.includes('selectedOptions'));
  assert.ok(readFnDecl.includes("tag === 'input' && (type === 'checkbox' || type === 'radio')"));

  const readFn = new Function(`return (${readFnDecl})`)();
  const prevGcs = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({
    getPropertyValue: () => 'none',
  });
  try {
    assert.equal(
      readFn.call({ tagName: 'INPUT', type: 'password', value: 's3cr3t' }, 'value', ''),
      '[redacted]',
    );
    assert.equal(
      readFn.call(
        {
          tagName: 'SELECT',
          multiple: true,
          selectedOptions: [{ value: 'a' }, { value: 'b' }],
        },
        'value',
        '',
      ),
      'a, b',
    );
  } finally {
    (globalThis as { getComputedStyle?: unknown }).getComputedStyle = prevGcs;
  }
});

test('check retries once and refuses with toggle_failed when state does not match requested checked', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let clicks = 0;
  base.transport.send = async (tabId, method, params, sessionId) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (method === 'Runtime.callFunctionOn' && fn.includes('checkableRoles')) {
      return {
        result: { value: { checkable: true, checked: false, disabled: false } },
      } as never;
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      clicks += 1;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.check(1, { ref: 'e1', checked: true });
  assert.equal(clicks, 2);
  assert.equal(res.kind, 'actionRefused');
  assert.equal(res.reason, 'toggle_failed');
  assert.equal(res.observedValue, 'false');
});

test('runProgram updates initialOrigin after explicit cross-origin navigate', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let curUrl = 'https://app.example.com/start';
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Page.navigate') {
      curUrl = String(params?.url ?? curUrl);
      return {} as never;
    }
    if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('signals')) {
      return { result: { value: { url: curUrl, title: 'Next', signals: [] } } } as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  const res = await engine.runProgram(1, [
    { kind: 'navigate', url: 'https://other.example.org/page' },
    { kind: 'read', readKind: 'text' },
  ]);
  assert.equal(res.endedBy, 'completed');
  assert.equal(res.completedSteps, 2);
});

test('check treats aria-checked=mixed as null so check(false) clicks instead of short-circuiting', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let probeFnDecl = '';
  let clicks = 0;
  let state: boolean | null = null;
  base.transport.send = async (tabId, method, params, sessionId) => {
    const fn = String(params?.functionDeclaration ?? '');
    if (method === 'Runtime.callFunctionOn' && fn.includes('checkableRoles')) {
      probeFnDecl = fn;
      return {
        result: { value: { checkable: true, checked: state, disabled: false } },
      } as never;
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      clicks += 1;
      state = false;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.check(1, { ref: 'e1', checked: false });
  assert.equal(clicks, 1);
  assert.equal(res.kind, 'finished');
  assert.equal(res.changed, true);

  const probeFn = new Function(`return (${probeFnDecl})`)();
  const mixedOut = probeFn.call({
    tagName: 'DIV',
    hasAttribute: (k: string) => k === 'aria-checked',
    getAttribute: (k: string) => (k === 'role' ? 'checkbox' : k === 'aria-checked' ? 'mixed' : null),
    matches: () => false,
  }) as { checked: boolean | null };
  assert.equal(mixedOut.checked, null);
});

test('read(kind=attribute, attribute=value) redacts password inputs and download strips data URL fragment', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let readFnDecl = '';
  let dlInstallExpr = '';
  let emitEvent:
    | ((ev: { tabId: number; method: string; params?: Record<string, unknown> }) => void)
    | undefined;
  const origOnEvent = base.transport.onEvent?.bind(base.transport);
  base.transport.onEvent = (listener) => {
    emitEvent = listener;
    return origOnEvent ? origOnEvent(listener) : () => {};
  };

  const raw = 'frag-safe';
  const dataWithFragment = `data:text/plain;base64,${Buffer.from(raw, 'utf8').toString('base64')}#ignored-fragment`;

  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration ?? '').includes('readKind')) {
      readFnDecl = String(params?.functionDeclaration ?? '');
      return { result: { value: '[redacted]' } } as never;
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params?.expression ?? '');
      if (expr.includes('const decodeDataUrl =')) {
        dlInstallExpr = expr;
        return {} as never;
      }
      if (expr.includes('window.__batonDlResult || null')) {
        return { result: { value: null } } as never;
      }
      if (expr.includes('Boolean(window.__batonDlFormSubmitted)')) {
        return { result: { value: false } } as never;
      }
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      emitEvent?.({
        tabId: 1,
        method: 'Page.downloadWillBegin',
        params: { url: dataWithFragment, suggestedFilename: 'frag.txt' },
      });
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  await engine.read(1, { ref: 'e1', kind: 'attribute', attribute: 'value' });
  const readFn = new Function(`return (${readFnDecl})`)();
  const prevGcs = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({
    getPropertyValue: () => 'none',
  });
  try {
    assert.equal(
      readFn.call(
        {
          tagName: 'INPUT',
          type: 'password',
          getAttribute: () => 'secret-attr',
        },
        'attribute',
        'value',
      ),
      '[redacted]',
    );
  } finally {
    (globalThis as { getComputedStyle?: unknown }).getComputedStyle = prevGcs;
  }

  const dlRes = await engine.download(1, { ref: 'e1', timeoutMs: 1000 });
  assert.equal(dlRes.receipt.kind, 'finished');
  assert.equal(Buffer.from(dlRes.base64 ?? '', 'base64').toString('utf8'), raw);

  // Verify the injected in-page decodeDataUrl keeps \s escapes intact and decodes "aGVsbG8=" -> "hello"
  assert.ok(dlInstallExpr.includes('/;\\s*base64$/i'));
  assert.ok(dlInstallExpr.includes('percentDecoded.replace(/\\s+/g,'));
  const fnMatch = /const decodeDataUrl = (\([\s\S]*?\n\s*\});/.exec(dlInstallExpr);
  assert.ok(fnMatch?.[1]);
  const decodeDataUrl = new Function(`return ${fnMatch[1]}`)() as (url: string) => string | null;
  const decodedB64 = decodeDataUrl('data:text/plain;base64,aGVsbG8=#frag');
  assert.equal(decodedB64, 'aGVsbG8=');
  assert.equal(Buffer.from(decodedB64 ?? '', 'base64').toString('utf8'), 'hello');
});

test('TabLifecycleTracker ignores OOPIF Page.frameNavigated and waitForRenderFence short-circuits hidden tabs', async () => {
  let emitEvent:
    | ((ev: { tabId: number; method: string; params?: Record<string, unknown>; sessionId?: string }) => void)
    | undefined;
  let renderFenceExpr = '';
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent(listener) {
      emitEvent = listener;
      return () => {};
    },
    async hostCall() {
      return {};
    },
    async send(_tabId, method, params) {
      if (method === 'Runtime.evaluate') {
        renderFenceExpr = String(params?.expression ?? '');
        return { result: { value: true } } as never;
      }
      return {} as never;
    },
  };

  const tracker = new TabLifecycleTracker(transport);
  emitEvent?.({
    tabId: 1,
    method: 'Page.frameNavigated',
    params: { frame: { id: 'main', url: 'https://example.com/' } },
  });
  emitEvent?.({
    tabId: 1,
    method: 'Page.frameStoppedLoading',
    params: { frameId: 'main' },
  });
  assert.equal(tracker.getNavSeq(1), 1);

  // OOPIF root navigation must NOT increment navSeq or set loading=true
  emitEvent?.({
    tabId: 1,
    sessionId: 'oopif-session-1',
    method: 'Page.frameNavigated',
    params: { frame: { id: 'oopif-root', url: 'https://ads.example.net/' } },
  });
  assert.equal(tracker.getNavSeq(1), 1);
  assert.equal(tracker.isLoading(1), false);

  await tracker.waitForRenderFence(1, 300);
  assert.ok(renderFenceExpr.includes("document.visibilityState === 'hidden' || typeof requestAnimationFrame !== 'function'"));
});

test('evalInPage times out unresolved Promise and releases ref objectId', async () => {
  const base = createEngineMockTransport({});
  const origSend = base.transport.send.bind(base.transport);
  let releasedObjectId: string | undefined;
  base.transport.send = async (tabId, method, params, sessionId) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration ?? '').includes('__safeSerialize')) {
      const fn = new Function(`return (${String(params?.functionDeclaration ?? '')})`)();
      const evaluated = await fn.call({ id: 'el-1' });
      return { result: { value: evaluated } } as never;
    }
    if (method === 'Runtime.releaseObject') {
      releasedObjectId = String(params?.objectId ?? '');
      return {} as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.evalInPage(1, {
    ref: 'e1',
    expression: 'new Promise(() => {})',
    timeoutMs: 80,
  });
  assert.equal(res.ok, false);
  assert.ok((res.error ?? '').includes('timed out'));
  assert.ok(releasedObjectId);
});

test('userPaused immediately resolves pending approvalWaiters with false', async () => {
  const base = createEngineMockTransport({});
  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);

  const clickPromise = engine.click(1, {
    ref: 'e1',
    requireApproval: true,
    approvalPrompt: 'Confirm action',
  });
  await new Promise((r) => setTimeout(r, 30));
  base.emitUserPaused(1);
  const receipt = await clickPromise;
  assert.equal(receipt.kind, 'approvalRequired');
});

test('uploadFiles ref mode still runs drop-carrier fallback when resolveActionablePoint fails', async () => {
  const base = createEngineMockTransport({ uploadProbeMode: 'none' });
  const origSend = base.transport.send.bind(base.transport);
  let carrierCreatedViaCallFunctionOn = false;
  let carrierFilesSet = false;
  let dispatchedDrop = false;
  let chooserIntercepted = false;
  let mouseDispatched = false;

  base.transport.send = async (tabId, method, params, sessionId) => {
    const fnDecl = String(params?.functionDeclaration ?? '');
    if (method === 'Page.setInterceptFileChooserDialog') {
      chooserIntercepted = true;
    }
    if (method === 'Input.dispatchMouseEvent') {
      mouseDispatched = true;
    }
    if (method === 'Runtime.callFunctionOn' && fnDecl.includes('elementsFromPoint')) {
      return { result: { value: { hit: false } } } as never;
    }
    if (method === 'Runtime.callFunctionOn' && fnDecl.includes("createElement('input')")) {
      carrierCreatedViaCallFunctionOn = Boolean(params?.objectId);
      assert.ok(fnDecl.includes('ownerDocument'));
      return { result: { objectId: 'obj-carrier-iframe' } } as never;
    }
    if (method === 'DOM.setFileInputFiles' && params?.objectId === 'obj-carrier-iframe') {
      carrierFilesSet = true;
      return {} as never;
    }
    if (method === 'Runtime.callFunctionOn' && fnDecl.includes('wantsDrop')) {
      assert.ok(fnDecl.includes('defaultView'));
      dispatchedDrop = true;
      return { result: { value: { status: 'dropped', count: 1 } } } as never;
    }
    if (method === 'Runtime.releaseObject' && params?.objectId === 'obj-carrier-iframe') {
      return {} as never;
    }
    return origSend(tabId, method, params, sessionId);
  };

  const engine = new BrowserCoreEngine(base.transport);
  await engine.observe(1);
  const res = await engine.uploadFiles(1, {
    ref: 'e1',
    files: ['/tmp/iframe-drop.txt'],
    observeAfter: false,
  });

  assert.equal(res.kind, 'finished');
  assert.equal(chooserIntercepted, false);
  assert.equal(mouseDispatched, false);
  assert.equal(carrierCreatedViaCallFunctionOn, true);
  assert.equal(carrierFilesSet, true);
  assert.equal(dispatchedDrop, true);
});
