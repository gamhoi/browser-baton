import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WebSocket } from 'ws';
import { BrowserCoreEngine } from '../core/engine.js';
import { SERVER_VERSION } from '../shared/version.js';
import { ExtensionBridgeServer } from './bridge-server.js';
import {
  computeFileFingerprint,
  DEFAULT_BRIDGE_PORTS,
  getStateFilePath,
  removeDaemonStateIfOwned,
  writeDaemonState,
} from './daemon-state.js';
import { createBrowserMcpServer } from './mcp-server.js';
import { WebSocketMcpTransport } from './ws-mcp-transport.js';

export interface StartDaemonOptions {
  ports?: readonly number[];
  explicitPort?: number;
  homeDir?: string;
  idleTimeoutMs?: number;
  exitOnIdle?: boolean;
  buildHash?: string;
}

export interface DaemonHandle {
  port: number;
  token: string;
  stateFilePath: string;
  bridge: ExtensionBridgeServer;
  engine: BrowserCoreEngine;
  close: () => Promise<void>;
}

export async function startDaemon(
  options: StartDaemonOptions = {},
): Promise<DaemonHandle> {
  const token = randomBytes(24).toString('hex');
  const explicitPort = options.explicitPort;
  const candidatePorts =
    options.ports && options.ports.length > 0
      ? options.ports
      : explicitPort !== undefined
        ? [explicitPort]
        : DEFAULT_BRIDGE_PORTS;

  const stateFilePath = getStateFilePath(
    explicitPort && explicitPort > 0 ? explicitPort : undefined,
    options.homeDir,
  );
  const idleTimeoutMs =
    options.idleTimeoutMs ?? Number(process.env.BROWSER_BATON_IDLE_MS || 10_000);

  const activeClients = new Set<McpServer>();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let engine!: BrowserCoreEngine;
  let bridge!: ExtensionBridgeServer;

  const armIdleTimer = () => {
    if (idleTimer || closed || idleTimeoutMs <= 0 || activeClients.size > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeClients.size === 0 && !closed) {
        console.error('[daemon] Idle timeout reached; shutting down.');
        void close().then(() => {
          if (options.exitOnIdle) process.exit(0);
        });
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const cancelIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const onClientSocket = (socket: WebSocket) => {
    if (closed) {
      socket.close();
      return;
    }
    cancelIdleTimer();
    const mcpServer = createBrowserMcpServer(engine, bridge);
    const transport = new WebSocketMcpTransport(socket);
    activeClients.add(mcpServer);

    socket.once('close', () => {
      activeClients.delete(mcpServer);
      void mcpServer.close().catch(() => {});
      if (activeClients.size === 0) {
        armIdleTimer();
      }
    });

    void mcpServer.connect(transport).catch((err) => {
      console.error('[daemon] Failed to connect MCP client transport:', err);
      activeClients.delete(mcpServer);
      socket.close();
    });
  };

  let lastErr: unknown;
  let bound = false;
  for (const port of candidatePorts) {
    const candidate = new ExtensionBridgeServer(port, '127.0.0.1', {
      clientToken: token,
      onClientSocket,
      onShutdownRequested: () => {
        void close().then(() => {
          if (options.exitOnIdle) process.exit(0);
        });
      },
    });
    try {
      await candidate.start();
      bridge = candidate;
      bound = true;
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  if (!bound || !bridge) {
    throw lastErr instanceof Error
      ? lastErr
      : new Error('Failed to bind any bridge port.');
  }

  engine = new BrowserCoreEngine(bridge);
  const actualPort = bridge.getActualPort();
  const buildHash =
    options.buildHash ?? (await computeFileFingerprint(fileURLToPath(import.meta.url)));

  await writeDaemonState(stateFilePath, {
    port: actualPort,
    pid: process.pid,
    version: SERVER_VERSION,
    buildHash,
    token,
    startedAt: new Date().toISOString(),
  });

  armIdleTimer();

  const close = async () => {
    if (closed) return;
    closed = true;
    cancelIdleTimer();
    await removeDaemonStateIfOwned(stateFilePath, process.pid);
    for (const client of activeClients) {
      await client.close().catch(() => {});
    }
    activeClients.clear();
    await bridge.close().catch(() => {});
  };

  return {
    port: actualPort,
    token,
    stateFilePath,
    bridge,
    engine,
    close,
  };
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  const portArgIdx = process.argv.indexOf('--port');
  const rawPort =
    portArgIdx !== -1 ? process.argv[portArgIdx + 1] : process.env.BROWSER_BATON_PORT;
  const explicitPort = rawPort ? Number(rawPort) : undefined;

  startDaemon({
    explicitPort: explicitPort && Number.isFinite(explicitPort) ? explicitPort : undefined,
    exitOnIdle: true,
  })
    .then((handle) => {
      console.error(
        `[daemon] Shared daemon v${SERVER_VERSION} ready on port ${handle.port} (pid=${process.pid}).`,
      );
      const onSig = () => {
        void handle.close().then(() => process.exit(0));
      };
      process.once('SIGINT', onSig);
      process.once('SIGTERM', onSig);
    })
    .catch((err) => {
      console.error('[daemon] Fatal error:', err);
      process.exit(1);
    });
}
