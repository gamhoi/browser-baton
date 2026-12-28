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

async function captureHitTestFn(
  quads: number[][],
): Promise<(...args: unknown[]) => unknown> {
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
      if (method === 'DOM.getContentQuads') return { quads } as never;
      if (method === 'DOM.getBoxModel') return {} as never;
      if (method === 'Runtime.callFunctionOn') {
        callIdx += 1;
        if (callIdx === 1) return { result: { value: { ok: true } } } as never;
        hitFnDecl = String(params?.functionDeclaration ?? '');
        return { result: { value: { hit: true, x: 10, y: 10 } } } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };
  await resolveActionablePoint(transport, 7, entry);
  return new Function(`return (${hitFnDecl})`)() as (...args: unknown[]) => unknown;
}

function makeFakeElement(
  tagName: string,
  attrs: Record<string, string | boolean | null | undefined> = {},
  extra: Record<string, unknown> = {},
) {
  const el: Record<string, unknown> = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    parentElement: null,
    getAttribute(name: string) {
      const v = attrs[name];
      return v === undefined || v === null || v === false ? null : String(v);
    },
    hasAttribute(name: string) {
      const v = attrs[name];
      return v !== undefined && v !== null && v !== false;
    },
    getRootNode() {
      return extra.ownerDocument;
    },
    ...extra,
  };
  return el;
}

test('HIT_TEST_PROBE_FN forwards 0x0 file input to its label hit point', async () => {
  const hitFn = await captureHitTestFn([]);
  const fakeWindow = { innerWidth: 1000, innerHeight: 800, location: { href: 'https://example.com/' } };
  const body = makeFakeElement('body');
  const label = makeFakeElement('label', {}, {
    getClientRects: () => [{ left: 40, top: 60, width: 120, height: 30 }],
  });
  const fileInput = makeFakeElement('input', {}, { type: 'file', disabled: false, labels: [label] });
  label.control = fileInput;
  const doc = {
    body,
    documentElement: makeFakeElement('html'),
    baseURI: 'https://example.com/',
    defaultView: { getComputedStyle: () => ({ visibility: 'visible', display: 'block', pointerEvents: 'auto' }) },
    elementsFromPoint: () => [label],
  };
  label.ownerDocument = doc;
  fileInput.ownerDocument = doc;

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = fakeWindow;
  try {
    const res = hitFn.call(fileInput, [], true) as {
      hit: boolean;
      x?: number;
      y?: number;
      forwardedPoint?: { x: number; y: number };
    };
    assert.equal(res.hit, true);
    assert.equal(res.x, 100);
    assert.equal(res.y, 75);
    assert.deepEqual(res.forwardedPoint, { x: 100, y: 75 });
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('HIT_TEST_PROBE_FN allows same-destination link overlay and rejects mismatched or blocked links', async () => {
  const hitFn = await captureHitTestFn([[10, 10, 110, 10, 110, 40, 10, 40]]);
  const fakeWindow = { innerWidth: 1000, innerHeight: 800, location: { href: 'https://example.com/list' } };
  const body = makeFakeElement('body');
  const makeLinkDoc = (overlayAttrs: Record<string, string | boolean>, intermediateBtn = false) => {
    const targetLink = makeFakeElement('a', { href: '/item/42', target: '_blank' }, { href: 'https://example.com/item/42' });
    const overlayLink = makeFakeElement('a', overlayAttrs, { href: new URL(String(overlayAttrs.href ?? ''), 'https://example.com/list').href });
    const innerSpan = makeFakeElement('span', {}, { parentElement: intermediateBtn ? null : overlayLink });
    if (intermediateBtn) {
      const innerBtn = makeFakeElement('button', {}, { parentElement: overlayLink });
      innerSpan.parentElement = innerBtn;
    }
    const doc = {
      body,
      documentElement: makeFakeElement('html'),
      baseURI: 'https://example.com/list',
      elementsFromPoint: () => [innerSpan, overlayLink, targetLink],
    };
    targetLink.ownerDocument = doc;
    overlayLink.ownerDocument = doc;
    innerSpan.ownerDocument = doc;
    return { targetLink, doc };
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = fakeWindow;
  try {
    const ok = makeLinkDoc({ href: '/item/42', target: '_blank' });
    assert.equal((hitFn.call(ok.targetLink, [{ x: 50, y: 20 }], false) as { hit: boolean }).hit, true);

    const diffHref = makeLinkDoc({ href: '/item/99', target: '_blank' });
    assert.equal((hitFn.call(diffHref.targetLink, [{ x: 50, y: 20 }], false) as { hit: boolean }).hit, false);

    const diffTarget = makeLinkDoc({ href: '/item/42', target: '_self' });
    assert.equal((hitFn.call(diffTarget.targetLink, [{ x: 50, y: 20 }], false) as { hit: boolean }).hit, false);

    const diffDownload = makeLinkDoc({ href: '/item/42', target: '_blank', download: 'a.pdf' });
    assert.equal((hitFn.call(diffDownload.targetLink, [{ x: 50, y: 20 }], false) as { hit: boolean }).hit, false);

    const blockedBtn = makeLinkDoc({ href: '/item/42', target: '_blank' }, true);
    assert.equal((hitFn.call(blockedBtn.targetLink, [{ x: 50, y: 20 }], false) as { hit: boolean }).hit, false);
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('HIT_TEST_PROBE_FN allows composite range overlay in shared container and rejects unsafe cases', async () => {
  const hitFn = await captureHitTestFn([[10, 10, 210, 10, 210, 30, 10, 30]]);
  const fakeWindow = { innerWidth: 1000, innerHeight: 800, location: { href: 'https://example.com/' } };
  const body = makeFakeElement('body');
  const html = makeFakeElement('html');

  const runCase = (opts: { parentIsBody?: boolean; disabled?: boolean; foreignBetween?: boolean }) => {
    const container = opts.parentIsBody ? body : makeFakeElement('div', {}, { parentElement: body });
    const range = makeFakeElement('input', {}, { type: 'range', disabled: Boolean(opts.disabled), parentElement: container });
    const thumb = makeFakeElement('div', {}, { parentElement: container });
    const thumbLabel = makeFakeElement('span', {}, { parentElement: thumb });
    const foreign = makeFakeElement('div', {}, { parentElement: body });
    const stack = opts.foreignBetween ? [thumbLabel, thumb, foreign, range] : [thumbLabel, thumb, range];
    const doc = {
      body,
      documentElement: html,
      baseURI: 'https://example.com/',
      elementsFromPoint: () => stack,
    };
    for (const el of [container, range, thumb, thumbLabel, foreign]) {
      el.ownerDocument = doc;
      el.getRootNode = () => doc;
    }
    return hitFn.call(range, [{ x: 100, y: 20 }], false) as { hit: boolean };
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = fakeWindow;
  try {
    assert.equal(runCase({}).hit, true);
    assert.equal(runCase({ disabled: true }).hit, false);
    assert.equal(runCase({ parentIsBody: true }).hit, false);
    assert.equal(runCase({ foreignBetween: true }).hit, false);
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});
