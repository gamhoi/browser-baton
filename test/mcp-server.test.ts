import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CdpTransport } from '../src/core/cdp.js';
import { BrowserCoreEngine } from '../src/core/engine.js';
import type { ExtensionBridgeServer } from '../src/server/bridge-server.js';
import { createBrowserMcpServer } from '../src/server/mcp-server.js';

interface MockCdpEvent {
  tabId: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

function createMcpHarness() {
  const listeners = new Set<(event: MockCdpEvent) => void>();
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  let pageExpanded = false;

  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async hostCall(method) {
      if (method === 'tabs.list') {
        return [
          {
            tabId: 1,
            windowId: 1,
            url: 'https://app.example.com/',
            title: 'Demo',
            active: true,
            attached: true,
          },
        ];
      }
      if (method === 'tabs.sessions') return [];
      return { ok: true };
    },
    async send(_tabId, method, params, sessionId) {
      cdpCalls.push({ method, params, sessionId });
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', url: 'https://app.example.com/' } } } as never;
      }
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: 2400,
            clientHeight: 1600,
            scale: 1,
          },
          cssContentSize: { width: 2400, height: 3200 },
        } as never;
      }
      if (method === 'DOMSnapshot.captureSnapshot') {
        return {
          strings: ['BUTTON', 'DIV'],
          documents: [
            {
              nodes: { backendNodeId: [10, 11], nodeName: [0, 1], isClickable: { index: [0] } },
              layout: { nodeIndex: [0, 1], bounds: [[10, 10, 100, 36], [10, 60, 100, 36]] },
            },
          ],
        } as never;
      }
      if (method === 'Accessibility.getFullAXTree') {
        const nodes: Array<Record<string, unknown>> = [
          {
            nodeId: 'root',
            role: { value: 'RootWebArea' },
            childIds: pageExpanded ? ['btn1', 'menu1'] : ['btn1'],
          },
          {
            nodeId: 'btn1',
            parentId: 'root',
            role: { value: 'button' },
            name: { value: 'Menu' },
            backendDOMNodeId: 10,
            properties: [{ name: 'expanded', value: { value: pageExpanded } }],
            childIds: [],
          },
        ];
        if (pageExpanded) {
          nodes.push({
            nodeId: 'menu1',
            parentId: 'root',
            role: { value: 'menuitem' },
            name: { value: 'Export CSV' },
            backendDOMNodeId: 11,
            childIds: [],
          });
        }
        return { nodes } as never;
      }
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj-10' } } as never;
      }
      if (method === 'DOM.getContentQuads') {
        return { quads: [[10, 10, 110, 10, 110, 46, 10, 46]] } as never;
      }
      if (method === 'Runtime.callFunctionOn') {
        const fn = String(params?.functionDeclaration ?? '');
        if (fn.includes('__safeSerialize')) {
          return {
            result: {
              value: { ok: true, type: 'object', text: '{"tag":"BUTTON","oopif":"yes"}' },
            },
          } as never;
        }
        if (fn.includes('elementsFromPoint')) {
          return { result: { value: { hit: true, x: 60, y: 28 } } } as never;
        }
        if (fn.includes('getBoundingClientRect') || fn.includes('checkVisibility')) {
          return {
            result: {
              value: {
                visible: true,
                disabled: false,
                obscured: false,
                hitPoint: { x: 60, y: 28 },
                tag: 'button',
                text: 'Menu',
                rect: { left: 10, top: 10, width: 100, height: 36 },
              },
            },
          } as never;
        }
        return { result: { value: { ok: true } } } as never;
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('__safeSerialize')) {
          return { result: { value: { ok: true, type: 'string', text: 'Demo' } } } as never;
        }
        if (expr.includes('__batonMaskedPasswords')) {
          return { result: { value: 0 } } as never;
        }
        if (expr.includes('signals')) {
          return {
            result: { value: { url: 'https://app.example.com/', title: 'Demo', signals: [] } },
          } as never;
        }
        if (expr.includes('innerText')) {
          return { result: { value: 'Hello World' } } as never;
        }
        return { result: { value: { url: 'https://app.example.com/', title: 'Demo', signals: [] } } } as never;
      }
      if (method === 'Input.dispatchMouseEvent') {
        if (params?.type === 'mouseReleased') {
          pageExpanded = true;
        }
        return {} as never;
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('fake-image').toString('base64') } as never;
      }
      if (method === 'Page.printToPDF') {
        return { data: Buffer.from('%PDF-1.4').toString('base64') } as never;
      }
      if (method === 'Network.getResponseBody') {
        return { body: '{"ok":true}', base64Encoded: false } as never;
      }
      return {} as never;
    },
  };

  const emit = (ev: MockCdpEvent) => {
    for (const listener of listeners) listener(ev);
  };

  const engine = new BrowserCoreEngine(transport);
  const bridge = {
    isConnected: () => true,
    getPort: () => 9333,
    getExtensionVersion: () => '0.6.1',
  } as unknown as ExtensionBridgeServer;

  return {
    engine,
    bridge,
    emit,
    cdpCalls,
    setExpanded(v: boolean) {
      pageExpanded = v;
    },
  };
}

test('MCP server exposes 12 consolidated tools under 8000 schema chars with auto-delta, alerts, capture scaling, and P1 tools', async () => {
  const harness = createMcpHarness();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createBrowserMcpServer(harness.engine, harness.bridge);
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);

  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 12);
    const totalChars = JSON.stringify(listed.tools).length;
    assert.ok(totalChars < 8000, `Expected schema < 8000 chars, got ${totalChars}`);

    const names = new Set(listed.tools.map((t) => t.name));
    for (const required of [
      'browser_tabs',
      'browser_navigate',
      'browser_observe',
      'browser_read',
      'browser_act',
      'browser_capture',
      'browser_upload',
      'browser_download',
      'browser_wait_for_resume',
      'browser_console',
      'browser_network',
      'browser_eval',
    ]) {
      assert.ok(names.has(required), `Missing tool ${required}`);
    }

    // Status via browser_tabs
    const statusRes = await client.callTool({
      name: 'browser_tabs',
      arguments: { action: 'status' },
    });
    const statusText = ((statusRes.content as Array<{ text?: string }>)[0]?.text) ?? '';
    assert.equal(JSON.parse(statusText).port, 9333);

    // Initial observe establishes baseline
    const obsRes = await client.callTool({
      name: 'browser_observe',
      arguments: { tabId: 1 },
    });
    const obsText = ((obsRes.content as Array<{ text?: string }>)[0]?.text) ?? '';
    assert.ok(obsText.includes('button "Menu" [ref=e1]'));

    // Single-step browser_act click returns compact delta WITHOUT diagnostic alert when clean
    const actRes = await client.callTool({
      name: 'browser_act',
      arguments: { tabId: 1, steps: [{ op: 'click', ref: 'e1' }] },
    });
    const actText = (actRes.content as Array<{ text?: string }>)
      .map((c) => c.text ?? '')
      .join('\n');
    assert.ok(actText.includes('✓ click'));
    assert.ok(actText.includes('Delta (gen=2, +1 ~1 -0)'));
    assert.ok(!actText.includes('Tab 1 |'));
    assert.ok(!actText.includes('Viewport '));
    assert.ok(actText.includes('+ menuitem "Export CSV" [ref=e2]'));
    assert.ok(!actText.includes('⚠'));

    // Error occurring during browser_act triggers passive ⚠ alert
    harness.emit({
      tabId: 1,
      method: 'Runtime.consoleAPICalled',
      params: { type: 'error', args: [{ type: 'string', value: 'Boom!' }] },
    });
    // Use watermark check via read step on browser_act after emitting error inside click
    const origEmit = harness.emit;
    const origSend = (harness.engine as unknown as { transport: CdpTransport }).transport.send;
    (harness.engine as unknown as { transport: CdpTransport }).transport.send = async (
      tabId,
      method,
      params,
      sessionId,
    ) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
        origEmit({
          tabId: 1,
          method: 'Runtime.consoleAPICalled',
          params: { type: 'error', args: [{ type: 'string', value: 'Click failed!' }] },
        });
      }
      return origSend(tabId, method, params, sessionId);
    };
    const actErrRes = await client.callTool({
      name: 'browser_act',
      arguments: { tabId: 1, steps: [{ op: 'click', ref: 'e1' }] },
    });
    const actErrText = ((actErrRes.content as Array<{ text?: string }>)[0]?.text) ?? '';
    assert.ok(actErrText.includes('⚠ 1 error'));

    // browser_capture defaults to jpeg scaled to <=1568px
    const capRes = await client.callTool({
      name: 'browser_capture',
      arguments: { tabId: 1 },
    });
    const capCall = harness.cdpCalls.filter((c) => c.method === 'Page.captureScreenshot').pop();
    assert.equal(capCall?.params?.format, 'jpeg');
    assert.equal(capCall?.params?.quality, 80);
    const clip = capCall?.params?.clip as { width: number; height: number; scale: number } | undefined;
    assert.ok(clip);
    assert.ok(Math.round(clip.width * clip.scale) <= 1568);
    assert.equal((capRes.content as Array<{ mimeType?: string }>)[1]?.mimeType, 'image/jpeg');

    // browser_capture PDF passes landscape: true
    await client.callTool({
      name: 'browser_capture',
      arguments: { tabId: 1, format: 'pdf', landscape: true },
    });
    const pdfCall = harness.cdpCalls.filter((c) => c.method === 'Page.printToPDF').pop();
    assert.equal(pdfCall?.params?.landscape, true);

    // P1: browser_console
    const conRes = await client.callTool({
      name: 'browser_console',
      arguments: { tabId: 1, errorsOnly: true },
    });
    const conText = ((conRes.content as Array<{ text?: string }>)[0]?.text) ?? '';
    assert.ok(conText.includes('Click failed!'));

    // P1: browser_network list + detail
    harness.emit({
      tabId: 1,
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-1',
        type: 'Fetch',
        request: {
          url: 'https://app.example.com/api/data',
          method: 'GET',
          headers: { Authorization: 'Bearer topsecret' },
        },
      },
    });
    harness.emit({
      tabId: 1,
      method: 'Network.responseReceived',
      params: {
        requestId: 'r-1',
        type: 'Fetch',
        response: { status: 200, mimeType: 'application/json', headers: {} },
      },
    });
    const netListRes = await client.callTool({
      name: 'browser_network',
      arguments: { tabId: 1 },
    });
    assert.ok(((netListRes.content as Array<{ text?: string }>)[0]?.text ?? '').includes('#1 GET 200'));
    const netDetailRes = await client.callTool({
      name: 'browser_network',
      arguments: { tabId: 1, requestId: 1, includeBody: true },
    });
    const detailJson = JSON.parse(
      ((netDetailRes.content as Array<{ text?: string }>)[0]?.text) ?? '{}',
    );
    assert.equal(detailJson.requestHeaders.Authorization, '[redacted]');
    assert.equal(detailJson.body, '{"ok":true}');

    // P1: browser_eval (plain expression + ref-bound OOPIF sessionId)
    const evalRes = await client.callTool({
      name: 'browser_eval',
      arguments: { tabId: 1, expression: 'document.title' },
    });
    assert.equal(((evalRes.content as Array<{ text?: string }>)[0]?.text), 'Demo');

    harness.engine.refs.register(1, {
      frameId: 'oopif-frame',
      sessionId: 'sess-99',
      backendNodeId: 777,
      role: 'button',
      name: 'OOP',
    });
    const evalRefRes = await client.callTool({
      name: 'browser_eval',
      arguments: { tabId: 1, ref: 'e3', expression: 'el => el.tagName' },
    });
    const callFn = harness.cdpCalls.filter((c) => c.method === 'Runtime.callFunctionOn').pop();
    assert.equal(callFn?.sessionId, 'sess-99');
    assert.ok(((evalRefRes.content as Array<{ text?: string }>)[0]?.text ?? '').includes('oopif'));

    // scroll with changed: false prints (unchanged)
    const origScroll = harness.engine.scroll.bind(harness.engine);
    harness.engine.scroll = async () => ({
      kind: 'finished',
      action: 'scroll',
      tabId: 1,
      changed: false,
    });
    const scrollRes = await client.callTool({
      name: 'browser_act',
      arguments: { tabId: 1, steps: [{ op: 'scroll', direction: 'down' }], observe: 'none' },
    });
    harness.engine.scroll = origScroll;
    const scrollText = ((scrollRes.content as Array<{ text?: string }>)[0]?.text) ?? '';
    assert.ok(scrollText.includes('✓ scroll (unchanged)'));

    // userActionRequired + reason + message print on kind: 'finished' click receipts
    const origClick = harness.engine.click.bind(harness.engine);
    harness.engine.click = async () => ({
      kind: 'finished',
      action: 'click',
      tabId: 1,
      changed: false,
      userActionRequired: true,
      reason: 'possible_native_dialog_blocking',
      message: 'Check Chrome prompt',
    });
    const clickWarnRes = await client.callTool({
      name: 'browser_act',
      arguments: { tabId: 1, steps: [{ op: 'click', ref: 'e1' }], observe: 'none' },
    });
    harness.engine.click = origClick;
    const clickWarnText = ((clickWarnRes.content as Array<{ text?: string }>)[0]?.text) ?? '';
    assert.ok(clickWarnText.includes('[userActionRequired]'));
    assert.ok(clickWarnText.includes('reason=possible_native_dialog_blocking'));
    assert.ok(clickWarnText.includes('Check Chrome prompt'));

    // domStable wait does not set quietMs equal to overall timeoutMs
    let capturedWaitCondition: { kind?: string; quietMs?: number } | undefined;
    let capturedWaitTimeout: number | undefined;
    const origWaitFor = harness.engine.waitFor.bind(harness.engine);
    harness.engine.waitFor = async (_tabId, cond, timeoutMs) => {
      capturedWaitCondition = cond as { kind?: string; quietMs?: number };
      capturedWaitTimeout = timeoutMs;
      return { kind: 'finished', action: 'wait', tabId: 1 };
    };
    await client.callTool({
      name: 'browser_act',
      arguments: { tabId: 1, steps: [{ op: 'wait', waitFor: 'domStable', ms: 1500 }], observe: 'none' },
    });
    harness.engine.waitFor = origWaitFor;
    assert.equal(capturedWaitCondition?.kind, 'domStable');
    assert.equal(capturedWaitCondition?.quietMs, undefined);
    assert.equal(capturedWaitTimeout, 1500);

    // userPaused rejects browser_eval
    harness.engine.clearUserPause(1);
    (harness.engine as unknown as { userPausedTabs: Set<number> }).userPausedTabs.add(1);
    const pausedEval = await client.callTool({
      name: 'browser_eval',
      arguments: { tabId: 1, expression: '1+1' },
    });
    assert.equal(pausedEval.isError, true);
  } finally {
    await client.close();
    await server.close();
  }
});
