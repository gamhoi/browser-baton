import assert from 'node:assert/strict';
import test from 'node:test';
import { observePage } from '../src/core/ax-observe.js';
import type { CdpTransport } from '../src/core/cdp.js';
import { RefRegistry } from '../src/core/refs.js';

function createMockTransport(): CdpTransport {
  return {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return { ok: true };
    },
    async send(_tabId, method) {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'main-frame', url: 'https://shop.example.com/checkout' },
          },
        } as never;
      }
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: {
            pageX: 0,
            pageY: 120,
            clientWidth: 1280,
            clientHeight: 800,
            scale: 1,
          },
          cssContentSize: { width: 1280, height: 2400 },
        } as never;
      }
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            value: {
              url: 'https://shop.example.com/checkout',
              title: 'Checkout - Example Shop',
              signals: [
                { kind: 'passwordInputPresent' },
                { kind: 'checkoutPage' },
              ],
            },
          },
        } as never;
      }
      if (method === 'DOMSnapshot.captureSnapshot') {
        return {
          strings: ['DIV', 'BUTTON', 'INPUT'],
          documents: [
            {
              nodes: {
                backendNodeId: [10, 11, 12],
                nodeName: [0, 1, 2],
                isClickable: { index: [1] },
              },
              layout: {
                nodeIndex: [0, 1, 2],
                bounds: [[0, 0, 100, 100], [10, 10, 80, 32], [10, 50, 200, 32]],
              },
            },
          ],
        } as never;
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            {
              nodeId: 'n1',
              role: { type: 'role', value: 'RootWebArea' },
              childIds: ['n2', 'n3', 'n4', 'n5'],
            },
            {
              nodeId: 'n2',
              parentId: 'n1',
              role: { type: 'role', value: 'generic' },
              ignored: true,
              childIds: [],
            },
            {
              nodeId: 'n3',
              parentId: 'n1',
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Pay Now' },
              backendDOMNodeId: 11,
              childIds: [],
            },
            {
              nodeId: 'n4',
              parentId: 'n1',
              role: { type: 'role', value: 'textbox' },
              name: { type: 'computedString', value: 'Password' },
              value: { type: 'string', value: 'super-secret' },
              properties: [
                { name: 'inputType', value: { type: 'string', value: 'password' } },
                { name: 'focused', value: { type: 'boolean', value: true } },
              ],
              backendDOMNodeId: 12,
              childIds: [],
            },
            {
              nodeId: 'n5',
              parentId: 'n1',
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Hidden Button' },
              properties: [{ name: 'hidden', value: { type: 'boolean', value: true } }],
              backendDOMNodeId: 99,
              childIds: [],
            },
          ],
        } as never;
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  };
}

test('observePage filters noise, assigns refs, masks password value, and captures signals', async () => {
  const refs = new RefRegistry();
  const obs = await observePage(createMockTransport(), refs, 42);

  assert.equal(obs.tabId, 42);
  assert.equal(obs.generation, 1);
  assert.equal(obs.refCount, 2);
  assert.equal(obs.viewport.scrollMaxY, 1600);
  assert.equal(obs.signals.length, 2);
  assert.ok(obs.treeText.includes('- button "Pay Now" [ref=e1]'));
  assert.ok(obs.treeText.includes('- textbox "Password" [ref=e2] (value="••••••", focused)'));
  assert.ok(!obs.treeText.includes('super-secret'));
  assert.ok(!obs.treeText.includes('Hidden Button'));

  const e1 = refs.resolve(42, 'e1');
  assert.equal(e1?.backendNodeId, 11);
  assert.equal(e1?.tagName, 'button');
});

test('observePage preserves botCheck signal when reported by runtime probe', async () => {
  const base = createMockTransport();
  const botTransport: CdpTransport = {
    ...base,
    async send(tabId, method, params, sessionId) {
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            value: {
              url: 'https://www.amazon.com/checkpoint/continue',
              title: 'Amazon.com',
              signals: [{ kind: 'botCheck' }],
            },
          },
        } as never;
      }
      return base.send(tabId, method, params, sessionId);
    },
  };

  const refs = new RefRegistry();
  const obs = await observePage(botTransport, refs, 42);
  assert.ok(obs.signals.some((s) => s.kind === 'botCheck'));
});

test('observePage collapses closed select with >8 options, extracts unnamed labelHint, and supports offsetLines pagination', async () => {
  const base = createMockTransport();
  const optionNodes = Array.from({ length: 12 }, (_, idx) => ({
    nodeId: `opt-${idx}`,
    parentId: 'sel1',
    role: { type: 'role', value: 'option' },
    name: { type: 'computedString', value: `Country ${idx + 1}` },
    backendDOMNodeId: 200 + idx,
    childIds: [],
  }));

  const richTransport: CdpTransport = {
    ...base,
    async send(tabId, method, params, sessionId) {
      if (method === 'DOMSnapshot.captureSnapshot') {
        return {
          strings: ['SELECT', 'BUTTON', 'INPUT', 'src', '/images/upload_photo.gif'],
          documents: [
            {
              nodes: {
                backendNodeId: [50, 51, 52],
                nodeName: [0, 1, 2],
                attributes: [[], [], [3, 4]],
                isClickable: { index: [1, 2] },
              },
              layout: {
                nodeIndex: [0, 1, 2],
                bounds: [[0, 0, 200, 30], [0, 40, 100, 30], [0, 80, 100, 30]],
              },
            },
          ],
        } as never;
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            {
              nodeId: 'root',
              role: { type: 'role', value: 'RootWebArea' },
              childIds: ['sel1', 'imgBtn', 'nextBtn'],
            },
            {
              nodeId: 'sel1',
              parentId: 'root',
              role: { type: 'role', value: 'combobox' },
              name: { type: 'computedString', value: 'Country' },
              value: { type: 'string', value: 'Country 1' },
              properties: [{ name: 'expanded', value: { type: 'boolean', value: false } }],
              backendDOMNodeId: 50,
              childIds: optionNodes.map((o) => o.nodeId),
            },
            ...optionNodes,
            {
              nodeId: 'imgBtn',
              parentId: 'root',
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: '' },
              backendDOMNodeId: 52,
              childIds: [],
            },
            {
              nodeId: 'nextBtn',
              parentId: 'root',
              role: { type: 'role', value: 'button' },
              name: { type: 'computedString', value: 'Next: Confirm' },
              backendDOMNodeId: 51,
              childIds: [],
            },
          ],
        } as never;
      }
      return base.send(tabId, method, params, sessionId);
    },
  };

  const refs = new RefRegistry();
  const page1 = await observePage(richTransport, refs, 42, { maxLines: 2, offsetLines: 0 });
  assert.ok(page1.treeText.includes('options=12 (collapsed)'));
  assert.ok(!page1.treeText.includes('Country 12'));
  assert.ok(page1.treeText.includes('labelHint="upload_photo.gif"'));
  assert.equal(page1.truncated, true);
  assert.equal(page1.nextOffset, 2);
  assert.equal(page1.totalLines, 3);

  const page2 = await observePage(richTransport, refs, 42, { maxLines: 2, offsetLines: 2 });
  assert.ok(page2.treeText.includes('- button "Next: Confirm"'));
  assert.equal(page2.truncated, false);
  assert.equal(page2.nextOffset, undefined);
});

test('observePage skips hidden 0x0 child iframes while keeping visible child iframes', async () => {
  const base = createMockTransport();
  const fetchedFrames: string[] = [];

  const frameTransport: CdpTransport = {
    ...base,
    async send(tabId, method, params, sessionId) {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'main', url: 'https://example.com' },
            childFrames: [
              { frame: { id: 'visible-frame', url: 'https://example.com/embed' } },
              { frame: { id: 'hidden-frame', url: 'https://example.com/preload' } },
            ],
          },
        } as never;
      }
      if (method === 'DOMSnapshot.captureSnapshot') {
        return {
          strings: ['IFRAME'],
          documents: [
            {
              nodes: {
                backendNodeId: [201, 202],
                nodeName: [0, 0],
                isClickable: { index: [] },
              },
              layout: {
                nodeIndex: [0, 1],
                bounds: [
                  [0, 0, 400, 300],
                  [0, 0, 0, 0],
                ],
              },
            },
          ],
        } as never;
      }
      if (method === 'DOM.getFrameOwner') {
        const fid = String(params?.frameId ?? '');
        if (fid === 'visible-frame') return { backendNodeId: 201 } as never;
        if (fid === 'hidden-frame') return { backendNodeId: 202 } as never;
      }
      if (method === 'Accessibility.getFullAXTree') {
        const fid = String(params?.frameId ?? 'main');
        fetchedFrames.push(fid);
        return {
          nodes: [
            {
              nodeId: `${fid}-root`,
              role: { value: 'RootWebArea' },
              childIds: [`${fid}-btn`],
            },
            {
              nodeId: `${fid}-btn`,
              parentId: `${fid}-root`,
              role: { value: 'button' },
              name: { value: `Btn in ${fid}` },
              backendDOMNodeId: fid === 'main' ? 100 : 300,
              childIds: [],
            },
          ],
        } as never;
      }
      return base.send(tabId, method, params, sessionId);
    },
  };

  const refs = new RefRegistry();
  const obs = await observePage(frameTransport, refs, 42);
  assert.ok(fetchedFrames.includes('visible-frame'));
  assert.ok(!fetchedFrames.includes('hidden-frame'));
  assert.ok(obs.treeText.includes('[iframe frameId=visible-frame]'));
  assert.ok(!obs.treeText.includes('[iframe frameId=hidden-frame]'));
});

test('observePage strips zero-width chars and traverses OOPIF sessions with sessionId on refs', async () => {
  const base = createMockTransport();
  const oopifTransport: CdpTransport = {
    ...base,
    async hostCall(method) {
      if (method === 'tabs.sessions') {
        return [
          {
            sessionId: 'sess-oopif-1',
            targetId: 'target-oopif-1',
            url: 'https://payments.thirdparty.com/embed',
          },
        ];
      }
      return { ok: true };
    },
    async send(tabId, method, params, sessionId) {
      if (method === 'Accessibility.getFullAXTree' && sessionId === 'sess-oopif-1') {
        return {
          nodes: [
            {
              nodeId: 'o-root',
              role: { value: 'RootWebArea' },
              childIds: ['o-btn'],
            },
            {
              nodeId: 'o-btn',
              parentId: 'o-root',
              role: { value: 'button' },
              name: { value: 'Confirm\u200b\u00ad Pay' },
              backendDOMNodeId: 888,
              childIds: [],
            },
          ],
        } as never;
      }
      return base.send(tabId, method, params, sessionId);
    },
  };

  const refs = new RefRegistry();
  const obs = await observePage(oopifTransport, refs, 42);
  assert.ok(obs.treeText.includes('[oopif sessionId=sess-oopif-1 url=https://payments.thirdparty.com/embed]'));
  assert.ok(obs.treeText.includes('- button "Confirm Pay" [ref=e3]'));
  assert.ok(!obs.treeText.includes('\u200b'));
  const e3 = refs.resolve(42, 'e3');
  assert.equal(e3?.sessionId, 'sess-oopif-1');
  assert.equal(e3?.backendNodeId, 888);
});
