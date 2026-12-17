import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { WebSocket } from 'ws';
import { SERVER_VERSION } from '../shared/version.js';
import {
  compareSemver,
  computeFileFingerprint,
  getStateFilePath,
  probeDaemonHealth,
  readDaemonState,
} from './daemon-state.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface EnsureDaemonOptions {
  explicitPort?: number;
  homeDir?: string;
  daemonScriptPath?: string;
}

export async function ensureDaemon(
  options: EnsureDaemonOptions = {},
): Promise<{ port: number; token: string }> {
  const explicitPort =
    options.explicitPort ??
    (process.env.BROWSER_BATON_PORT ? Number(process.env.BROWSER_BATON_PORT) : undefined);
  const stateFilePath = getStateFilePath(
    explicitPort && explicitPort > 0 ? explicitPort : undefined,
    options.homeDir,
  );

  const daemonScriptPath =
    options.daemonScriptPath ?? path.join(import.meta.dirname, 'daemon.js');
  const expectedBuildHash = await computeFileFingerprint(daemonScriptPath);

  const existing = await readDaemonState(stateFilePath);
  if (existing) {
    const health = await probeDaemonHealth(existing.port, 1200);
    if (health && health.pid === existing.pid) {
      const versionCmp = compareSemver(SERVER_VERSION, existing.version);
      const buildChanged =
        versionCmp === 0 &&
        Boolean(expectedBuildHash) &&
        existing.buildHash !== expectedBuildHash;
      if (versionCmp > 0 || buildChanged) {
        console.error(
          versionCmp > 0
            ? `[mcp] Upgrading shared daemon from v${existing.version} to v${SERVER_VERSION}…`
            : `[mcp] Restarting shared daemon due to updated build (${expectedBuildHash})…`,
        );
        await fetch(`http://127.0.0.1:${existing.port}/shutdown`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${existing.token}` },
          signal: AbortSignal.timeout(2000),
        }).catch(() => {});

        const shutdownDeadline = Date.now() + 3000;
        while (Date.now() < shutdownDeadline) {
          const stillAlive = await probeDaemonHealth(existing.port, 400);
          if (!stillAlive) break;
          await sleep(100);
        }
      } else {
        return { port: existing.port, token: existing.token };
      }
    }
  }

  const args = [daemonScriptPath];
  if (explicitPort && explicitPort > 0) {
    args.push('--port', String(explicitPort));
  }

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ...(options.homeDir ? { BROWSER_BATON_HOME: options.homeDir } : {}),
    },
  });
  child.unref();

  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const state = await readDaemonState(stateFilePath);
    if (state) {
      const health = await probeDaemonHealth(state.port, 600);
      if (health && health.pid === state.pid) {
        return { port: state.port, token: state.token };
      }
    }
    await sleep(100);
  }

  throw new Error(
    `Timed out waiting for shared browser daemon (${daemonScriptPath}) to start.`,
  );
}

export async function runThinStdioBridge(conn: {
  port: number;
  token: string;
}): Promise<void> {
  const url = `ws://127.0.0.1:${conn.port}/client?token=${encodeURIComponent(conn.token)}`;
  const ws = new WebSocket(url);

  const pendingLines: string[] = [];
  let wsOpen = false;
  let closed = false;

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const cleanup = (exitCode = 0) => {
    if (closed) return;
    closed = true;
    rl.close();
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    } catch {
      // ignore
    }
    process.exit(exitCode);
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (wsOpen && ws.readyState === WebSocket.OPEN) {
      ws.send(trimmed);
    } else {
      pendingLines.push(trimmed);
    }
  });

  rl.on('close', () => {
    cleanup(0);
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => {
      wsOpen = true;
      while (pendingLines.length > 0) {
        const line = pendingLines.shift()!;
        ws.send(line);
      }
      resolve();
    });
    ws.once('error', (err) => {
      reject(err);
    });
  });

  ws.on('message', (raw) => {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    if (text.trim()) {
      process.stdout.write(`${text.trim()}\n`);
    }
  });

  ws.on('close', () => {
    cleanup(0);
  });

  ws.on('error', (err) => {
    console.error('[mcp] Thin bridge WebSocket error:', err.message);
    cleanup(1);
  });

  process.once('SIGINT', () => cleanup(0));
  process.once('SIGTERM', () => cleanup(0));
}
