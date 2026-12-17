import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectBlankTargetClick,
  quadCentroid,
  resolveActionablePoint,
  sampleQuadPoints,
} from '../src/core/actionability.js';
import type { CdpTransport } from '../src/core/cdp.js';
import type { RefEntry } from '../src/shared/protocol.js';

const entry: RefEntry = {
  ref: 'e1',
  tabId: 7,
  frameId: 'main',
  backendNodeId: 77,
  role: 'button',
  name: 'Checkout',
  generation: 1,
};

test('quadCentroid and sampleQuadPoints compute expected coordinates', () => {
  const quad = [100, 200, 200, 200, 200, 240, 100, 240];
  assert.deepEqual(quadCentroid(quad), { x: 150, y: 220 });
  const pts = sampleQuadPoints(quad);
  assert.equal(pts.length, 5);
  assert.deepEqual(pts[0], { x: 150, y: 220 });
});

test('resolveActionablePoint detects obscured element and returns obscuredBy metadata', async () => {
  let callIdx = 0;
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-77' } } as never;
      if (method === 'DOM.scrollIntoViewIfNeeded') return {} as never;
      if (method === 'DOM.getContentQuads') {
        return { quads: [[100, 200, 200, 200, 200, 240, 100, 240]] } as never;
      }
      if (method === 'Runtime.callFunctionOn') {
        callIdx += 1;
        if (callIdx === 1) {
          return { result: { value: { ok: true } } } as never;
        }
        return {
          result: {
            value: {
              hit: false,
              obscuredBy: {
                tag: 'div',
                id: 'cookie-banner',
                role: 'dialog',
                text: 'Accept cookies',
              },
            },
          },
        } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const res = await resolveActionablePoint(transport, 7, entry);
  assert.equal(res.actionable, false);
  assert.equal(res.reason, 'obscured');
  assert.deepEqual(res.obscuredBy, {
    tag: 'div',
    id: 'cookie-banner',
    role: 'dialog',
    text: 'Accept cookies',
  });
});

test('resolveActionablePoint returns actionable hit point when clear', async () => {
  let callIdx = 0;
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-77' } } as never;
      if (method === 'DOM.scrollIntoViewIfNeeded') return {} as never;
      if (method === 'DOM.getContentQuads') {
        return { quads: [[10, 20, 110, 20, 110, 60, 10, 60]] } as never;
      }
      if (method === 'Runtime.callFunctionOn') {
        callIdx += 1;
        if (callIdx === 1) return { result: { value: { ok: true } } } as never;
        return { result: { value: { hit: true, x: 60, y: 40 } } } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const res = await resolveActionablePoint(transport, 7, entry);
  assert.equal(res.actionable, true);
  assert.equal(res.x, 60);
  assert.equal(res.y, 40);
});

test('resolveActionablePoint checks visibility without checkVisibility and runs hit-test probes', async () => {
  let visFnDecl = '';
  let hitFnDecl = '';
  let callIdx = 0;
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method, params) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-77' } } as never;
      if (method === 'DOM.scrollIntoViewIfNeeded') return {} as never;
      if (method === 'DOM.getContentQuads') {
        return { quads: [[10, 20, 30, 20, 30, 40, 10, 40]] } as never;
      }
      if (method === 'Runtime.callFunctionOn') {
        callIdx += 1;
        if (callIdx === 1) {
          visFnDecl = String(params?.functionDeclaration ?? '');
          return { result: { value: { ok: true } } } as never;
        }
        hitFnDecl = String(params?.functionDeclaration ?? '');
        return { result: { value: { hit: true, x: 20, y: 30 } } } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const res = await resolveActionablePoint(transport, 7, entry);
  assert.equal(res.actionable, true);
  assert.ok(!visFnDecl.includes('checkVisibility'));
  assert.ok(visFnDecl.includes('element_inert_or_hidden'));
  assert.ok(hitFnDecl.includes('targetRootForHost'));
  assert.ok(hitFnDecl.includes('slottedTextSlotAt'));
  assert.ok(hitFnDecl.includes('isExactTargetLabel'));
  assert.ok(hitFnDecl.includes('forwardedPoint'));
});

test('resolveActionablePoint forwards 0x0 native checkbox/radio to label hit point', async () => {
  let callIdx = 0;
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-77' } } as never;
      if (method === 'DOM.scrollIntoViewIfNeeded') return {} as never;
      if (method === 'DOM.getContentQuads') return { quads: [] } as never;
      if (method === 'DOM.getBoxModel') return {} as never;
      if (method === 'Runtime.callFunctionOn') {
        callIdx += 1;
        if (callIdx === 1) return { result: { value: { ok: true } } } as never;
        return {
          result: {
            value: {
              hit: true,
              x: 310,
              y: 535,
              forwardedPoint: { x: 310, y: 535 },
            },
          },
        } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const res = await resolveActionablePoint(transport, 7, entry);
  assert.equal(res.actionable, true);
  assert.equal(res.x, 310);
  assert.equal(res.y, 535);
});

test('detectBlankTargetClick reports _blank links cleanly', async () => {
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-77' } } as never;
      if (method === 'Runtime.callFunctionOn') {
        return {
          result: { value: { opensNewTab: true, url: 'https://example.com/new' } },
        } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const blank = await detectBlankTargetClick(transport, 7, entry);
  assert.equal(blank.opensNewTab, true);
  assert.equal(blank.url, 'https://example.com/new');
});
