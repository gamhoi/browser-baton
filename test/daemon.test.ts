import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { startDaemon } from '../src/server/daemon.js';
import { readDaemonState } from '../src/server/daemon-state.js';
import { SERVER_VERSION } from '../src/shared/version.js';

function httpRequest(
  port: number,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function connectClientWs(
  url: string,
  headers?: Record<string, string>,
): Promise<{ ws?: WebSocket; statusCode?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.once('open', () => resolve({ ws }));
    ws.once('unexpected-response', (_req, res) => {
      resolve({ statusCode: res.statusCode });
    });
    ws.once('error', () => {
      // handled via unexpected-response or close
    });
  });
}

function rpcCall(
  ws: WebSocket,
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`RPC ${method} timed out`));
    }, 5000);

    const onMsg = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: unknown;
      };
      if (msg.id === id) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        if (msg.error) {
          reject(new Error(`RPC ${method} error: ${JSON.stringify(msg.error)}`));
        } else {
          resolve(msg.result ?? {});
        }
      }
    };

    ws.on('message', onMsg);
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
}

async function initMcpClient(
  port: number,
  token: string,
  name: string,
): Promise<WebSocket> {
  const conn = await connectClientWs(
    `ws://127.0.0.1:${port}/client?token=${encodeURIComponent(token)}`,
  );
  assert.ok(conn.ws, `Expected client ${name} WebSocket to connect`);
  const ws = conn.ws;

  const initRes = await rpcCall(ws, 1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name, version: '1.0.0' },
  });
  assert.equal(
    (initRes.serverInfo as { version?: string } | undefined)?.version,
    SERVER_VERSION,
  );
  ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  return ws;
}

test('Shared daemon serves /health, rejects non-loopback Host & unauthorized /client, and shares one daemon across two concurrent MCP clients', async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baton-daemon-test-'));
  const daemon = await startDaemon({
    ports: [0],
    homeDir,
    idleTimeoutMs: 60_000,
    exitOnIdle: false,
  });

  try {
    // 1. State file persisted with port, pid, token
    const saved = await readDaemonState(daemon.stateFilePath);
    assert.ok(saved);
    assert.equal(saved.port, daemon.port);
    assert.equal(saved.pid, process.pid);
    assert.equal(saved.token, daemon.token);

    // 2. GET /health returns 200 + CORS
    const healthRes = await httpRequest(daemon.port, '/health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers['access-control-allow-origin'], '*');
    const healthJson = JSON.parse(healthRes.body) as {
      ok: boolean;
      service: string;
      version: string;
      extensionConnected: boolean;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, 'browser-baton');
    assert.equal(healthJson.version, SERVER_VERSION);
    assert.equal(healthJson.extensionConnected, false);

    // 3. Reject non-loopback Host (DNS rebinding protection)
    const badHost = await httpRequest(daemon.port, '/health', {
      headers: { Host: 'evil.example.com:9333' },
    });
    assert.equal(badHost.status, 403);

    // 4. Reject /client without valid token or with browser Origin
    const noToken = await connectClientWs(`ws://127.0.0.1:${daemon.port}/client`);
    assert.equal(noToken.statusCode, 401);

    const browserOrigin = await connectClientWs(
      `ws://127.0.0.1:${daemon.port}/client?token=${daemon.token}`,
      { Origin: 'https://evil.example.com' },
    );
    assert.equal(browserOrigin.statusCode, 403);

    // 5. Two concurrent MCP clients connect simultaneously to the same shared daemon
    const [ws1, ws2] = await Promise.all([
      initMcpClient(daemon.port, daemon.token, 'client-a'),
      initMcpClient(daemon.port, daemon.token, 'client-b'),
    ]);

    try {
      const [tools1, status1, status2] = await Promise.all([
        rpcCall(ws1, 2, 'tools/list'),
        rpcCall(ws1, 3, 'tools/call', {
          name: 'browser_tabs',
          arguments: { action: 'status' },
        }),
        rpcCall(ws2, 2, 'tools/call', {
          name: 'browser_tabs',
          arguments: { action: 'status' },
        }),
      ]);

      const toolNames = ((tools1.tools as Array<{ name: string }>) ?? []).map(
        (t) => t.name,
      );
      assert.equal(toolNames.length, 12);
      assert.ok(toolNames.includes('browser_tabs'));
      assert.ok(toolNames.includes('browser_act'));
      assert.ok(toolNames.includes('browser_observe'));
      assert.ok(toolNames.includes('browser_console'));
      assert.ok(toolNames.includes('browser_network'));
      assert.ok(toolNames.includes('browser_eval'));
      assert.ok(toolNames.includes('browser_upload'));
      assert.ok(toolNames.includes('browser_wait_for_resume'));

      const s1Text = ((status1.content as Array<{ text?: string }>) ?? [])[0]?.text ?? '';
      const s2Text = ((status2.content as Array<{ text?: string }>) ?? [])[0]?.text ?? '';
      assert.equal(JSON.parse(s1Text).port, daemon.port);
      assert.equal(JSON.parse(s2Text).port, daemon.port);
      assert.equal(JSON.parse(s1Text).serverVersion, SERVER_VERSION);
    } finally {
      ws1.close();
      ws2.close();
    }

    // 6. POST /shutdown rejects wrong token (401) and accepts valid token (200)
    const badShutdown = await httpRequest(daemon.port, '/shutdown', {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong' },
    });
    assert.equal(badShutdown.status, 401);

    const goodShutdown = await httpRequest(daemon.port, '/shutdown', {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    assert.equal(goodShutdown.status, 200);

    await new Promise((r) => setTimeout(r, 100));
    const afterClose = await readDaemonState(daemon.stateFilePath);
    assert.equal(afterClose, null);
  } finally {
    await daemon.close().catch(() => {});
    await fs.rm(homeDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Shared daemon persists buildHash and exits cleanly when idle timeout elapses', async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baton-daemon-idle-test-'));
  const daemon = await startDaemon({
    ports: [0],
    homeDir,
    idleTimeoutMs: 150,
    exitOnIdle: false,
  });

  try {
    const saved = await readDaemonState(daemon.stateFilePath);
    assert.ok(saved?.buildHash && saved.buildHash.length === 16);

    await new Promise((r) => setTimeout(r, 300));
    const afterIdle = await readDaemonState(daemon.stateFilePath);
    assert.equal(afterIdle, null);
  } finally {
    await daemon.close().catch(() => {});
    await fs.rm(homeDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Bridge rejects a second browser with 4009 without kicking the first, allows same instanceId replacement, and accepts second after disconnect', async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'baton-daemon-lock-test-'));
  const daemon = await startDaemon({
    ports: [0],
    homeDir,
    idleTimeoutMs: 60_000,
    exitOnIdle: false,
  });

  const openExt = (instanceId: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${daemon.port}/extension?instanceId=${encodeURIComponent(instanceId)}`,
        { headers: { Origin: 'chrome-extension://abcdefghijklmnop' } },
      );
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });

  const waitClose = (ws: WebSocket) =>
    new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once('close', (code, reason) =>
        resolve({ code, reason: reason.toString('utf8') }),
      );
    });

  try {
    const extA = await openExt('browser-a');
    const healthA = JSON.parse((await httpRequest(daemon.port, '/health')).body) as {
      extensionConnected: boolean;
      extensionInstanceId: string | null;
    };
    assert.equal(healthA.extensionConnected, true);
    assert.equal(healthA.extensionInstanceId, 'browser-a');

    // Second browser must be rejected with 4009 while extA stays open
    const extB = new WebSocket(
      `ws://127.0.0.1:${daemon.port}/extension?instanceId=browser-b`,
      { headers: { Origin: 'chrome-extension://zyxwvutsrqponmlk' } },
    );
    const closeB = await waitClose(extB);
    assert.equal(closeB.code, 4009);
    assert.equal(extA.readyState, WebSocket.OPEN);

    // Same instanceId replaces its own old socket cleanly
    const extAClosePromise = waitClose(extA);
    const extA2 = await openExt('browser-a');
    const closeA = await extAClosePromise;
    assert.equal(closeA.code, 1000);
    assert.equal(extA2.readyState, WebSocket.OPEN);

    // After first browser disconnects, second browser can connect cleanly
    const extA2ClosePromise = waitClose(extA2);
    extA2.close(1000, 'User disconnected');
    await extA2ClosePromise;
    await new Promise((r) => setTimeout(r, 50));

    const extB2 = await openExt('browser-b');
    const healthB = JSON.parse((await httpRequest(daemon.port, '/health')).body) as {
      extensionConnected: boolean;
      extensionInstanceId: string | null;
    };
    assert.equal(healthB.extensionConnected, true);
    assert.equal(healthB.extensionInstanceId, 'browser-b');
    extB2.close();
  } finally {
    await daemon.close().catch(() => {});
    await fs.rm(homeDir, { recursive: true, force: true }).catch(() => {});
  }
});
