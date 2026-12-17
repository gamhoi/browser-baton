import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BRIDGE_PORTS = [9333, 9334, 9335] as const;

export interface DaemonState {
  port: number;
  pid: number;
  version: string;
  buildHash?: string;
  token: string;
  startedAt: string;
}

export interface DaemonHealth {
  ok: boolean;
  service: string;
  version: string;
  pid: number;
  port: number;
  extensionConnected: boolean;
}

export function getDaemonHomeDir(homeDirOverride?: string): string {
  return homeDirOverride || process.env.BROWSER_BATON_HOME || path.join(os.homedir(), '.browser-baton');
}

export function getStateFilePath(explicitPort?: number, homeDirOverride?: string): string {
  const dir = getDaemonHomeDir(homeDirOverride);
  const name = explicitPort && explicitPort > 0 ? `daemon-${explicitPort}.json` : 'daemon.json';
  return path.join(dir, name);
}

export async function readDaemonState(filePath: string): Promise<DaemonState | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DaemonState>;
    if (
      typeof parsed.port === 'number' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.version === 'string' &&
      typeof parsed.token === 'string'
    ) {
      return parsed as DaemonState;
    }
    return null;
  } catch {
    return null;
  }
}

export async function writeDaemonState(
  filePath: string,
  state: DaemonState,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(state, null, 2), { mode: 0o600 });
  await fs.rename(tmpPath, filePath);
}

export async function removeDaemonStateIfOwned(
  filePath: string,
  ownerPid: number,
): Promise<void> {
  try {
    const cur = await readDaemonState(filePath);
    if (cur && cur.pid === ownerPid) {
      await fs.unlink(filePath);
    }
  } catch {
    // ignore
  }
}

export async function probeDaemonHealth(
  port: number,
  timeoutMs = 1500,
): Promise<DaemonHealth | null> {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as Partial<DaemonHealth>;
    if (data?.ok && data.service === 'browser-baton' && typeof data.pid === 'number') {
      return data as DaemonHealth;
    }
    return null;
  } catch {
    return null;
  }
}

export async function computeFileFingerprint(filePath: string): Promise<string | undefined> {
  try {
    const buf = await fs.readFile(filePath);
    return createHash('sha256').update(buf).digest('hex').slice(0, 16);
  } catch {
    return undefined;
  }
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}
