import assert from 'node:assert/strict';
import test from 'node:test';
import type { CdpTransport } from '../src/core/cdp.js';
import { TabDiagnosticsTracker } from '../src/core/diagnostics.js';

interface MockCdpEvent {
  tabId: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

function createDiagnosticsHarness() {
  const listeners = new Set<(event: MockCdpEvent) => void>();
  const bodyResponses = new Map<string, { body: string; base64Encoded: boolean }>();

  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async hostCall() {
      return { ok: true };
    },
    async send(_tabId, method, params) {
      if (method === 'Network.getResponseBody') {
        const id = String(params?.requestId ?? '');
        const hit = bodyResponses.get(id);
        if (!hit) throw new Error('No resource with given identifier');
        return hit as never;
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  };

  const emit = (ev: MockCdpEvent) => {
    for (const listener of listeners) listener(ev);
  };

  return { transport, emit, bodyResponses, tracker: new TabDiagnosticsTracker(transport) };
}

test('TabDiagnosticsTracker formats console logs, uncaught exceptions, filtering, and clearing', () => {
  const { tracker, emit } = createDiagnosticsHarness();

  emit({
    tabId: 1,
    method: 'Runtime.consoleAPICalled',
    params: {
      type: 'log',
      timestamp: 1000,
      args: [
        { type: 'string', value: 'loaded' },
        {
          type: 'object',
          preview: {
            properties: [
              { name: 'count', value: '3' },
              { name: 'ok', value: 'true' },
            ],
          },
        },
      ],
      stackTrace: {
        callFrames: [{ url: 'https://app.example.com/main.js', lineNumber: 9, columnNumber: 4 }],
      },
    },
  });

  emit({
    tabId: 1,
    method: 'Runtime.exceptionThrown',
    params: {
      timestamp: 1050,
      exceptionDetails: {
        text: 'Uncaught',
        exception: { type: 'object', description: 'TypeError: boom' },
        stackTrace: {
          callFrames: [
            { functionName: 'submit', url: 'https://app.example.com/app.js', lineNumber: 41, columnNumber: 1 },
          ],
        },
      },
    },
  });

  const all = tracker.getConsole(1);
  assert.equal(all.length, 2);
  assert.equal(all[0]?.text, 'loaded {count: 3, ok: true}');
  assert.equal(all[0]?.location, 'https://app.example.com/main.js:10:5');
  assert.equal(all[1]?.type, 'uncaught');
  assert.ok(all[1]?.text.includes('TypeError: boom'));
  assert.ok(all[1]?.text.includes('at submit (https://app.example.com/app.js:42:2)'));

  const errs = tracker.getConsole(1, { errorsOnly: true });
  assert.equal(errs.length, 1);
  assert.equal(errs[0]?.type, 'uncaught');

  const filtered = tracker.getConsole(1, { filter: 'main.js' });
  assert.equal(filtered.length, 1);

  tracker.getConsole(1, { clear: true });
  assert.equal(tracker.getConsole(1).length, 0);
});

test('TabDiagnosticsTracker tracks network requests, hides static assets, redacts auth headers, and decodes body', async () => {
  const { tracker, emit, bodyResponses } = createDiagnosticsHarness();

  // Static image request (hidden by default)
  emit({
    tabId: 1,
    method: 'Network.requestWillBeSent',
    params: {
      requestId: 'img-1',
      type: 'Image',
      timestamp: 1,
      request: { url: 'https://app.example.com/logo.png', method: 'GET', headers: {} },
    },
  });
  emit({
    tabId: 1,
    method: 'Network.responseReceived',
    params: {
      requestId: 'img-1',
      type: 'Image',
      response: { status: 200, statusText: 'OK', mimeType: 'image/png', headers: {} },
    },
  });

  // JSON API request with sensitive headers
  emit({
    tabId: 1,
    method: 'Network.requestWillBeSent',
    params: {
      requestId: 'api-1',
      type: 'XHR',
      timestamp: 2.0,
      request: {
        url: 'https://app.example.com/api/orders',
        method: 'POST',
        headers: {
          Authorization: 'Bearer secret-token',
          Cookie: 'session=abc',
          'Content-Type': 'application/json',
        },
        postData: '{"item":"rice"}',
      },
    },
  });
  emit({
    tabId: 1,
    method: 'Network.responseReceived',
    params: {
      requestId: 'api-1',
      type: 'XHR',
      response: {
        status: 500,
        statusText: 'Internal Server Error',
        mimeType: 'application/json',
        headers: {
          'Set-Cookie': 'sid=xyz',
          'X-Request-Id': 'req-42',
        },
      },
    },
  });
  emit({
    tabId: 1,
    method: 'Network.loadingFinished',
    params: { requestId: 'api-1', timestamp: 2.25, encodedDataLength: 120 },
  });

  // Binary request
  emit({
    tabId: 1,
    method: 'Network.requestWillBeSent',
    params: {
      requestId: 'bin-1',
      type: 'Other',
      timestamp: 3.0,
      request: { url: 'https://app.example.com/export.pdf', method: 'GET', headers: {} },
    },
  });
  emit({
    tabId: 1,
    method: 'Network.responseReceived',
    params: {
      requestId: 'bin-1',
      type: 'Other',
      response: { status: 200, mimeType: 'application/pdf', headers: {} },
    },
  });

  bodyResponses.set('api-1', {
    body: JSON.stringify({ error: 'db down', pad: 'x'.repeat(250) }),
    base64Encoded: false,
  });
  bodyResponses.set('bin-1', {
    body: Buffer.from('%PDF-1.7-binary').toString('base64'),
    base64Encoded: true,
  });

  const defaultList = tracker.listNetwork(1);
  assert.equal(defaultList.length, 2);
  assert.equal(defaultList[0]?.id, 2);
  assert.equal(defaultList[0]?.durationMs, 250);

  const withStatic = tracker.listNetwork(1, { includeStatic: true });
  assert.equal(withStatic.length, 3);

  const errList = tracker.listNetwork(1, { errorsOnly: true });
  assert.equal(errList.length, 1);
  assert.equal(errList[0]?.status, 500);

  const redacted = await tracker.getNetworkDetail(1, 2, { includeBody: true, maxChars: 200 });
  assert.equal(redacted.requestHeaders.Authorization, '[redacted]');
  assert.equal(redacted.requestHeaders.Cookie, '[redacted]');
  assert.equal(redacted.requestHeaders['Content-Type'], 'application/json');
  assert.equal(redacted.responseHeaders?.['Set-Cookie'], '[redacted]');
  assert.equal(redacted.responseHeaders?.['X-Request-Id'], 'req-42');
  assert.equal(redacted.bodyTruncated, true);
  assert.ok(redacted.body?.includes('db down'));

  const unredacted = await tracker.getNetworkDetail(1, 2, { includeAuthHeaders: true });
  assert.equal(unredacted.requestHeaders.Authorization, 'Bearer secret-token');

  const binDetail = await tracker.getNetworkDetail(1, 3, { includeBody: true });
  assert.equal(binDetail.body, undefined);
  assert.ok(binDetail.bodyNote?.includes('binary: application/pdf'));
});

test('TabDiagnosticsTracker getAlertsSince is zero-noise when clean, ignores favicon 404, and flags errors', () => {
  const { tracker, emit } = createDiagnosticsHarness();
  const wm0 = tracker.snapshotWatermark(1);
  assert.equal(tracker.getAlertsSince(1, wm0), undefined);

  // Regular log and favicon 404 should NOT alert
  emit({
    tabId: 1,
    method: 'Runtime.consoleAPICalled',
    params: { type: 'log', args: [{ type: 'string', value: 'info ok' }] },
  });
  emit({
    tabId: 1,
    method: 'Network.requestWillBeSent',
    params: {
      requestId: 'fav',
      type: 'Other',
      request: { url: 'https://app.example.com/favicon.ico', method: 'GET', headers: {} },
    },
  });
  emit({
    tabId: 1,
    method: 'Network.responseReceived',
    params: {
      requestId: 'fav',
      type: 'Other',
      response: { status: 404, mimeType: 'text/plain', headers: {} },
    },
  });
  assert.equal(tracker.getAlertsSince(1, wm0), undefined);

  // Real error and 500 should alert
  emit({
    tabId: 1,
    method: 'Runtime.consoleAPICalled',
    params: { type: 'error', args: [{ type: 'string', value: 'failed!' }] },
  });
  emit({
    tabId: 1,
    method: 'Network.requestWillBeSent',
    params: {
      requestId: 'api-err',
      type: 'Fetch',
      request: { url: 'https://app.example.com/api/pay', method: 'POST', headers: {} },
    },
  });
  emit({
    tabId: 1,
    method: 'Network.responseReceived',
    params: {
      requestId: 'api-err',
      type: 'Fetch',
      response: { status: 502, mimeType: 'text/plain', headers: {} },
    },
  });

  const alert = tracker.getAlertsSince(1, wm0);
  assert.ok(alert);
  assert.equal(alert.errorCount, 1);
  assert.equal(alert.failedRequestCount, 1);
  assert.equal(alert.summary, '1 error, 1 failed req (502 POST /api/pay)');
  assert.ok(!alert.summary.includes('?'));
  assert.ok(!alert.summary.includes('Call browser_console'));

  // Subsequent watermark after errors is clean again
  const wm1 = tracker.snapshotWatermark(1);
  assert.equal(tracker.getAlertsSince(1, wm1), undefined);
});
