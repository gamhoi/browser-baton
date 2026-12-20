import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  ApprovalDecisionListener,
  CdpEventListener,
  CdpTransport,
  TabDetachedListener,
  UserPausedListener,
  UserResumedListener,
} from '../core/cdp.js';
import type {
  ExtensionToServerMessage,
  HostCallParamsMap,
  HostMethod,
  ServerToExtensionMessage,
} from '../shared/protocol.js';
import { SERVER_VERSION } from '../shared/version.js';

export interface ExtensionBridgeServerOptions {
  clientToken?: string;
  onShutdownRequested?: () => void;
  onClientSocket?: (socket: WebSocket) => void;
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  const hostname = trimmed.startsWith('[')
    ? trimmed.replace(/^\[([^\]]+)\](:\d+)?$/, '$1')
    : trimmed.replace(/:\d+$/, '');
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ExtensionBridgeServer implements CdpTransport {
  private httpServer: http.Server | null = null;
  private extWss: WebSocketServer | null = null;
  private clientWss: WebSocketServer | null = null;
  private boundPort: number | null = null;
  private activeSocket: WebSocket | null = null;
  private activeInstanceId: string | null = null;
  private extensionVersion: string | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<CdpEventListener>();
  private readonly detachListeners = new Set<TabDetachedListener>();
  private readonly userPausedListeners = new Set<UserPausedListener>();
  private readonly userResumedListeners = new Set<UserResumedListener>();
  private readonly approvalDecisionListeners = new Set<ApprovalDecisionListener>();

  constructor(
    private readonly port: number = Number(process.env.BROWSER_BATON_PORT || 9333),
    private readonly host: string = '127.0.0.1',
    private readonly options: ExtensionBridgeServerOptions = {},
  ) {}

  getPort(): number {
    return this.boundPort ?? this.port;
  }

  getActualPort(): number {
    return this.boundPort ?? this.port;
  }

  getExtensionVersion(): string | null {
    return this.extensionVersion;
  }

  isConnected(): boolean {
    return this.activeSocket !== null && this.activeSocket.readyState === WebSocket.OPEN;
  }

  private rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
    try {
      socket.write(
        `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
    } catch {
      // ignore
    }
  }

  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden non-loopback Host' }));
      return;
    }

    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsed = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && parsed.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'browser-baton',
          version: SERVER_VERSION,
          pid: process.pid,
          port: this.getActualPort(),
          extensionConnected: this.isConnected(),
          extensionInstanceId: this.activeInstanceId,
        }),
      );
      return;
    }

    if (req.method === 'POST' && parsed.pathname === '/shutdown') {
      if (this.options.clientToken) {
        const auth = req.headers.authorization || '';
        const expected = `Bearer ${this.options.clientToken}`;
        if (auth !== expected) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
          return;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      if (this.options.onShutdownRequested) {
        setTimeout(() => this.options.onShutdownRequested?.(), 20);
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }

  async start(): Promise<void> {
    if (this.httpServer) return;
    await new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => this.handleHttpRequest(req, res));
      const extWss = new WebSocketServer({ noServer: true });
      const clientWss = new WebSocketServer({ noServer: true });

      extWss.on('connection', (socket, req) => {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const instanceId = reqUrl.searchParams.get('instanceId') || null;
        this.handleConnection(socket, instanceId);
      });

      clientWss.on('connection', (socket) => {
        this.options.onClientSocket?.(socket);
      });

      server.on('upgrade', (req, socket, head) => {
        if (!isLoopbackHost(req.headers.host)) {
          this.rejectUpgrade(socket, 403, 'Forbidden');
          return;
        }
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        const origin = req.headers.origin || '';

        if (parsed.pathname === '/' || parsed.pathname === '/extension') {
          if (origin && !origin.startsWith('chrome-extension://')) {
            console.error(`[bridge] Rejected extension WS from origin: ${origin}`);
            this.rejectUpgrade(socket, 403, 'Forbidden');
            return;
          }
          extWss.handleUpgrade(req, socket, head, (ws) => {
            extWss.emit('connection', ws, req);
          });
          return;
        }

        if (parsed.pathname === '/client') {
          if (origin) {
            console.error(`[bridge] Rejected client WS with browser origin: ${origin}`);
            this.rejectUpgrade(socket, 403, 'Forbidden');
            return;
          }
          if (
            this.options.clientToken &&
            parsed.searchParams.get('token') !== this.options.clientToken
          ) {
            this.rejectUpgrade(socket, 401, 'Unauthorized');
            return;
          }
          clientWss.handleUpgrade(req, socket, head, (ws) => {
            clientWss.emit('connection', ws, req);
          });
          return;
        }

        this.rejectUpgrade(socket, 404, 'Not Found');
      });

      server.once('listening', () => {
        this.httpServer = server;
        this.extWss = extWss;
        this.clientWss = clientWss;
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.boundPort = addr.port;
        }
        console.error(
          `[bridge] Listening on http://${this.host}:${this.getActualPort()} (WS /extension & /client, GET /health)`,
        );
        resolve();
      });

      server.once('error', (err) => {
        extWss.close();
        clientWss.close();
        const errno = err as NodeJS.ErrnoException;
        if (errno.code === 'EADDRINUSE') {
          reject(
            new Error(
              `WebSocket bridge port ${this.port} on ${this.host} is already in use by another process. ` +
                `Close the conflicting MCP server or set BROWSER_BATON_PORT=<another_port> in your MCP config (and update the extension URL to match).`,
            ),
          );
          return;
        }
        reject(err);
      });

      server.listen(this.port, this.host);
    });
  }

  private handleConnection(socket: WebSocket, instanceId: string | null): void {
    if (
      this.activeSocket &&
      this.activeSocket !== socket &&
      this.activeSocket.readyState === WebSocket.OPEN
    ) {
      if (instanceId && this.activeInstanceId && instanceId === this.activeInstanceId) {
        try {
          this.activeSocket.close(1000, 'Replaced by same extension instance');
        } catch {
          // ignore
        }
      } else {
        try {
          socket.close(4009, 'Bridge is already connected to another browser');
        } catch {
          // ignore
        }
        console.error('[bridge] Rejected second extension connection (occupied by another browser).');
        return;
      }
    }
    this.activeSocket = socket;
    this.activeInstanceId = instanceId;
    console.error('[bridge] Chrome extension connected.');

    socket.on('message', (raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      this.handleMessage(text);
    });

    socket.on('close', () => {
      if (this.activeSocket === socket) {
        this.activeSocket = null;
        this.activeInstanceId = null;
        this.extensionVersion = null;
        this.rejectAllPending('Chrome extension disconnected.');
        console.error('[bridge] Chrome extension disconnected.');
      }
    });

    socket.on('error', (err) => {
      console.error('[bridge] WebSocket error:', err.message);
    });
  }

  private handleMessage(raw: string): void {
    let msg: ExtensionToServerMessage;
    try {
      msg = JSON.parse(raw) as ExtensionToServerMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'hello':
        this.extensionVersion = msg.extensionVersion;
        console.error(
          `[bridge] Extension v${msg.extensionVersion} ready (${msg.tabs.length} tabs).`,
        );
        break;
      case 'cdp.response':
      case 'host.response': {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error));
        } else {
          entry.resolve(msg.result);
        }
        break;
      }
      case 'cdp.event': {
        for (const listener of this.eventListeners) {
          try {
            listener({
              tabId: msg.tabId,
              method: msg.method,
              params: msg.params,
              sessionId: msg.sessionId,
            });
          } catch {
            // ignore listener errors
          }
        }
        break;
      }
      case 'tab.detached': {
        for (const listener of this.detachListeners) {
          try {
            listener({ tabId: msg.tabId, reason: msg.reason });
          } catch {
            // ignore
          }
        }
        break;
      }
      case 'takeover.userPaused': {
        for (const listener of this.userPausedListeners) {
          try {
            listener({ tabId: msg.tabId });
          } catch {
            // ignore
          }
        }
        break;
      }
      case 'takeover.userResumed': {
        for (const listener of this.userResumedListeners) {
          try {
            listener({ tabId: msg.tabId, reason: msg.reason });
          } catch {
            // ignore
          }
        }
        break;
      }
      case 'approval.decision': {
        for (const listener of this.approvalDecisionListeners) {
          try {
            listener({
              tabId: msg.tabId,
              approvalId: msg.approvalId,
              approved: msg.approved,
            });
          } catch {
            // ignore
          }
        }
        break;
      }
      case 'pong':
        break;
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private sendAndAwait(
    payload: ServerToExtensionMessage,
    id: string,
    timeoutMs = 20_000,
  ): Promise<unknown> {
    if (!this.isConnected() || !this.activeSocket) {
      return Promise.reject(
        new Error(
          `Chrome extension is not connected to ws://${this.host}:${this.port}. Load dist/extension in Chrome and ensure it is enabled.`,
        ),
      );
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Bridge call ${payload.type} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.activeSocket!.send(JSON.stringify(payload));
    });
  }

  send<T = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T> {
    const id = randomUUID();
    return this.sendAndAwait(
      { type: 'cdp.send', id, tabId, method, params, sessionId },
      id,
    ) as Promise<T>;
  }

  hostCall<M extends HostMethod>(
    method: M,
    params: HostCallParamsMap[M],
  ): Promise<unknown> {
    const id = randomUUID();
    return this.sendAndAwait(
      {
        type: 'host.call',
        id,
        method,
        params: params as Record<string, unknown>,
      },
      id,
    );
  }

  onEvent(listener: CdpEventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onTabDetached(listener: TabDetachedListener): () => void {
    this.detachListeners.add(listener);
    return () => this.detachListeners.delete(listener);
  }

  onUserPaused(listener: UserPausedListener): () => void {
    this.userPausedListeners.add(listener);
    return () => this.userPausedListeners.delete(listener);
  }

  onUserResumed(listener: UserResumedListener): () => void {
    this.userResumedListeners.add(listener);
    return () => this.userResumedListeners.delete(listener);
  }

  onApprovalDecision(listener: ApprovalDecisionListener): () => void {
    this.approvalDecisionListeners.add(listener);
    return () => this.approvalDecisionListeners.delete(listener);
  }

  async close(): Promise<void> {
    this.rejectAllPending('Bridge server closing.');
    if (this.activeSocket) {
      try {
        this.activeSocket.close();
      } catch {
        // ignore
      }
      this.activeSocket = null;
    }
    if (this.extWss) {
      const extWss = this.extWss;
      this.extWss = null;
      await new Promise<void>((resolve) => extWss.close(() => resolve()));
    }
    if (this.clientWss) {
      for (const client of this.clientWss.clients) {
        try {
          client.close();
        } catch {
          // ignore
        }
      }
      const clientWss = this.clientWss;
      this.clientWss = null;
      await new Promise<void>((resolve) => clientWss.close(() => resolve()));
    }
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      this.boundPort = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}
