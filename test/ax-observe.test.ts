import assert from 'node:assert/strict';
import test from 'node:test';
import { computeObservationDelta, observePage, observePageWithLines } from '../src/core/ax-observe.js';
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

test('RefRegistry reuses stable refs on same navSeq and resets on navigation', () => {
  const refs = new RefRegistry();

  refs.beginSnapshot(1, 0);
  const a1 = refs.register(1, { frameId: 'main', backendNodeId: 10, role: 'button', name: 'A' });
  const b1 = refs.register(1, { frameId: 'main', backendNodeId: 20, role: 'button', name: 'B' });
  assert.equal(a1, 'e1');
  assert.equal(b1, 'e2');

  // Same document: new node inserted before existing nodes still preserves old refs
  refs.beginSnapshot(1, 0);
  const c2 = refs.register(1, { frameId: 'main', backendNodeId: 30, role: 'link', name: 'New' });
  const b2 = refs.register(1, { frameId: 'main', backendNodeId: 20, role: 'button', name: 'B' });
  const a2 = refs.register(1, { frameId: 'main', backendNodeId: 10, role: 'button', name: 'A' });
  assert.equal(c2, 'e3');
  assert.equal(b2, 'e2');
  assert.equal(a2, 'e1');

  // New document (navSeq changed): resets back to e1
  refs.beginSnapshot(1, 1);
  const x = refs.register(1, { frameId: 'main', backendNodeId: 99, role: 'button', name: 'X' });
  assert.equal(x, 'e1');
});

test('observePage supports interactive/full modes, query ancestor filtering, and scopeRef subtree while preserving outer refs', async () => {
  const base = createMockTransport();
  const richTransport: CdpTransport = {
    ...base,
    async send(tabId, method, params, sessionId) {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['outerBtn', 'form', 'staticIntro'] },
            { nodeId: 'outerBtn', parentId: 'root', role: { value: 'button' }, name: { value: 'Outer Action' }, backendDOMNodeId: 10, childIds: [] },
            { nodeId: 'staticIntro', parentId: 'root', role: { value: 'StaticText' }, name: { value: 'Welcome prose paragraph' }, childIds: [] },
            { nodeId: 'form', parentId: 'root', role: { value: 'form' }, name: { value: 'Search Form' }, backendDOMNodeId: 20, childIds: ['innerInput', 'innerBtn'] },
            { nodeId: 'innerInput', parentId: 'form', role: { value: 'textbox' }, name: { value: 'Keyword' }, backendDOMNodeId: 21, childIds: [] },
            { nodeId: 'innerBtn', parentId: 'form', role: { value: 'button' }, name: { value: 'Find Flights' }, backendDOMNodeId: 22, childIds: [] },
          ],
        } as never;
      }
      return base.send(tabId, method, params, sessionId);
    },
  };

  const refs = new RefRegistry();
  const interactive = await observePage(richTransport, refs, 7, { navSeq: 0, mode: 'interactive' });
  assert.ok(interactive.treeText.includes('Outer Action'));
  assert.ok(!interactive.treeText.includes('Welcome prose paragraph'));

  const full = await observePage(richTransport, refs, 7, { navSeq: 0, mode: 'full' });
  assert.ok(full.treeText.includes('Welcome prose paragraph'));

  const queried = await observePage(richTransport, refs, 7, {
    navSeq: 0,
    mode: 'interactive',
    query: 'find flights',
  });
  assert.ok(queried.treeText.includes('form "Search Form"'));
  assert.ok(queried.treeText.includes('Find Flights'));
  assert.ok(!queried.treeText.includes('Outer Action'));

  const formRef = refs.resolve(7, 'e2');
  assert.equal(formRef?.backendNodeId, 20);
  const scoped = await observePage(richTransport, refs, 7, {
    navSeq: 0,
    mode: 'interactive',
    scopeRef: 'e2',
  });
  assert.ok(scoped.treeText.includes('Search Form'));
  assert.ok(scoped.treeText.includes('Keyword'));
  assert.ok(!scoped.treeText.includes('Outer Action'));
  // Outer ref remains registered and resolvable
  assert.equal(refs.resolve(7, 'e1')?.backendNodeId, 10);
});

test('computeObservationDelta handles unchanged, small delta, major fallback, and navigation reset', async () => {
  const base = createMockTransport();
  const refs = new RefRegistry();
  const first = await observePageWithLines(base, refs, 42, { navSeq: 0, mode: 'interactive' });
  const prev = {
    url: first.obs.url,
    navSeq: 0,
    scrollY: first.obs.viewport.scrollY,
    pixelWidth: first.obs.viewport.pixelWidth,
    pixelHeight: first.obs.viewport.pixelHeight,
    lines: first.lines,
  };

  // Unchanged
  const sameDelta = computeObservationDelta(prev, { obs: first.obs, navSeq: 0, lines: first.lines });
  assert.equal(sameDelta.mode, 'delta');
  assert.equal(sameDelta.treeText, '');
  assert.equal(sameDelta.deltaSummary?.unchanged, true);

  // Small delta (+1 added, ~1 changed, -0 removed)
  const modifiedLines = [
    '- button "Pay Now" [ref=e1] (disabled)',
    first.lines[1],
    '- menuitem "Express" [ref=e3]',
  ];
  const smallDelta = computeObservationDelta(prev, {
    obs: { ...first.obs, treeText: modifiedLines.join('\n') },
    navSeq: 0,
    lines: modifiedLines,
  });
  assert.equal(smallDelta.mode, 'delta');
  assert.equal(smallDelta.deltaSummary?.unchanged, false);
  assert.equal(smallDelta.deltaSummary?.added, 1);
  assert.equal(smallDelta.deltaSummary?.changed, 1);
  assert.ok(smallDelta.treeText.includes('+ menuitem "Express" [ref=e3]'));
  assert.ok(smallDelta.treeText.includes('~ button "Pay Now" [ref=e1] (disabled)'));

  // Major change fallback (>45% and >20 changed lines)
  const hugeLines = Array.from({ length: 60 }, (_, i) => `- button "Item ${i}" [ref=e${i + 10}]`);
  const fallback = computeObservationDelta(prev, {
    obs: { ...first.obs, treeText: hugeLines.join('\n') },
    navSeq: 0,
    lines: hugeLines,
  });
  assert.equal(fallback.mode, 'interactive');

  // Navigation reset
  const navReset = computeObservationDelta(prev, { obs: first.obs, navSeq: 1, lines: first.lines });
  assert.equal(navReset.mode, 'interactive');
});

test('observePage enforces maxChars line-boundary truncation and reports urlChanged/viewportChanged delta flags', async () => {
  const base = createMockTransport();
  const manyNodes = Array.from({ length: 20 }, (_, i) => ({
    nodeId: `b${i}`,
    parentId: 'root',
    role: { value: 'button' },
    name: { value: `Action Button Number ${i} With Extra Description` },
    backendDOMNodeId: 100 + i,
    childIds: [],
  }));
  const manyTransport: CdpTransport = {
    ...base,
    async send(tabId, method, params, sessionId) {
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: manyNodes.map((n) => n.nodeId) },
            ...manyNodes,
          ],
        } as never;
      }
      return base.send(tabId, method, params, sessionId);
    },
  };

  const refs = new RefRegistry();
  const capped = await observePageWithLines(manyTransport, refs, 42, {
    navSeq: 0,
    mode: 'interactive',
    maxChars: 240,
  });
  assert.equal(capped.obs.truncated, true);
  assert.ok(capped.obs.nextOffset !== undefined && capped.obs.nextOffset < 20);
  assert.ok(capped.obs.treeText.includes('pass offsetLines='));

  const prev = {
    url: capped.obs.url,
    navSeq: 0,
    scrollY: capped.obs.viewport.scrollY,
    pixelWidth: capped.obs.viewport.pixelWidth,
    pixelHeight: capped.obs.viewport.pixelHeight,
    lines: capped.lines,
  };
  const scrolled = computeObservationDelta(prev, {
    obs: { ...capped.obs, viewport: { ...capped.obs.viewport, scrollY: 500 } },
    navSeq: 0,
    lines: capped.lines,
  });
  assert.equal(scrolled.deltaSummary?.unchanged, true);
  assert.equal(scrolled.deltaSummary?.urlChanged, false);
  assert.equal(scrolled.deltaSummary?.viewportChanged, true);

  const urlMoved = computeObservationDelta(prev, {
    obs: { ...capped.obs, url: 'https://shop.example.com/step2' },
    navSeq: 0,
    lines: capped.lines,
  });
  assert.equal(urlMoved.deltaSummary?.urlChanged, true);
});

test('observePage detects cursor:pointer clickable nodes, marks unavailable frames, and isolates refs by loaderId', async () => {
  const base = createMockTransport();
  let capturedComputedStyles: unknown;
  const cursorTransport: CdpTransport = {
    ...base,
    async send(tabId, method, params, sessionId) {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'main', loaderId: 'L1', url: 'https://shop.example.com/' },
            childFrames: [{ frame: { id: 'child-1', loaderId: 'C1', url: 'https://shop.example.com/f' } }],
          },
        } as never;
      }
      if (method === 'DOMSnapshot.captureSnapshot') {
        capturedComputedStyles = params?.computedStyles;
        return {
          strings: ['DIV', 'pointer'],
          documents: [
            {
              nodes: { backendNodeId: [50], nodeName: [0] },
              layout: { nodeIndex: [0], bounds: [[10, 10, 80, 30]], styles: [[1]] },
            },
          ],
        } as never;
      }
      if (method === 'DOM.getFrameOwner') {
        return { backendNodeId: 50 } as never;
      }
      if (method === 'Accessibility.getFullAXTree') {
        if (params?.frameId === 'child-1') {
          throw new Error('Frame unavailable');
        }
        return {
          nodes: [
            { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['d1'] },
            { nodeId: 'd1', parentId: 'root', role: { value: 'group' }, name: { value: 'Custom Tile' }, backendDOMNodeId: 50, childIds: [] },
          ],
        } as never;
      }
      return base.send(tabId, method, params, sessionId);
    },
  };

  const refs = new RefRegistry();
  const obs = await observePage(cursorTransport, refs, 10, { navSeq: 0, mode: 'interactive' });
  assert.deepEqual(capturedComputedStyles, ['cursor']);
  assert.ok(obs.treeText.includes('group "Custom Tile" [ref=e1] (clickable)'));
  assert.ok(obs.treeText.includes('[iframe frameId=child-1 unavailable]'));

  // loaderId isolation prevents ref reuse across child frame reload
  refs.beginSnapshot(20, 0);
  const beforeReload = refs.register(20, { frameId: 'child-1', loaderId: 'C1', backendNodeId: 7, role: 'button', name: 'Go' });
  refs.beginSnapshot(20, 0);
  const afterReload = refs.register(20, { frameId: 'child-1', loaderId: 'C2', backendNodeId: 7, role: 'button', name: 'Go' });
  assert.notEqual(beforeReload, afterReload);
});

test('observePage does not leak main-frame labelHint onto OOPIF elements with colliding backendNodeId', async () => {
  const base = createMockTransport();
  const collisionTransport: CdpTransport = {
    ...base,
    async hostCall(method) {
      if (method === 'tabs.sessions') {
        return [{ sessionId: 'oopif-1', targetId: 't-1', url: 'https://embed.example.org/' }];
      }
      return [];
    },
    async send(tabId, method, params, sessionId) {
      if (method === 'DOMSnapshot.captureSnapshot') {
        return {
          strings: ['BUTTON', 'aria-label', 'Main Frame Secret'],
          documents: [
            {
              nodes: {
                backendNodeId: [42],
                nodeName: [0],
                attributes: [[1, 2]],
              },
              layout: { nodeIndex: [0], bounds: [[0, 0, 100, 40]] },
            },
          ],
        } as never;
      }
      if (method === 'Accessibility.getFullAXTree' && sessionId === 'oopif-1') {
        return {
          nodes: [
            { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['b'] },
            { nodeId: 'b', parentId: 'r', role: { value: 'button' }, name: { value: '' }, backendDOMNodeId: 42, childIds: [] },
          ],
        } as never;
      }
      return base.send(tabId, method, params, sessionId);
    },
  };

  const refs = new RefRegistry();
  const obs = await observePage(collisionTransport, refs, 11, { navSeq: 0, mode: 'interactive' });
  assert.ok(obs.treeText.includes('[oopif sessionId=oopif-1'));
  assert.ok(!obs.treeText.includes('Main Frame Secret'));
});
