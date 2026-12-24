import type {
  ConsoleEntry,
  DiagnosticAlert,
  NetworkEntryDetail,
  NetworkEntrySummary,
} from '../shared/protocol.js';
import type { CdpTransport } from './cdp.js';

const MAX_CONSOLE_ENTRIES = 500;
const MAX_NETWORK_ENTRIES = 500;

const STATIC_RESOURCE_TYPES = new Set([
  'image',
  'stylesheet',
  'font',
  'media',
  'script',
  'manifest',
  'texttrack',
]);

const REDACTED_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
]);

interface RemoteObjectLike {
  type?: string;
  subtype?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  preview?: {
    properties?: Array<{ name?: string; value?: string; type?: string }>;
    overflow?: boolean;
  };
}

interface CallFrameLike {
  functionName?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

interface InternalNetworkEntry {
  id: number;
  cdpRequestId: string;
  sessionId?: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  failed?: string;
  durationMs?: number;
  bytes?: number;
  timestamp: number;
  startMonotonic?: number;
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
  errorFlagged?: boolean;
  errorSeq?: number;
}

interface TabDiagnosticsState {
  nextConsoleSeq: number;
  nextNetworkId: number;
  nextNetworkErrorSeq: number;
  console: ConsoleEntry[];
  network: InternalNetworkEntry[];
  networkByCdpId: Map<string, InternalNetworkEntry>;
}

export interface DiagnosticWatermark {
  consoleSeq: number;
  networkErrorSeq: number;
}

function normalizeConsoleType(raw?: string): ConsoleEntry['type'] {
  switch (raw) {
    case 'error':
    case 'assert':
      return 'error';
    case 'warning':
    case 'warn':
      return 'warning';
    case 'info':
    case 'dir':
    case 'table':
      return 'info';
    case 'debug':
    case 'trace':
      return 'debug';
    default:
      return 'log';
  }
}

function formatRemoteObject(obj?: RemoteObjectLike): string {
  if (!obj) return '';
  if (obj.unserializableValue !== undefined) return String(obj.unserializableValue);
  if (obj.type === 'string') return String(obj.value ?? '');
  if (obj.type === 'number' || obj.type === 'boolean' || obj.type === 'bigint') {
    return String(obj.value);
  }
  if (obj.type === 'undefined') return 'undefined';
  if (obj.subtype === 'null') return 'null';
  if (obj.preview?.properties && obj.preview.properties.length > 0) {
    const isArr = obj.subtype === 'array';
    const items = obj.preview.properties
      .slice(0, 8)
      .map((p) => (isArr ? String(p.value ?? '') : `${p.name}: ${p.value ?? ''}`));
    if (obj.preview.overflow) items.push('…');
    return isArr ? `[${items.join(', ')}]` : `{${items.join(', ')}}`;
  }
  if (obj.description) return obj.description;
  if (obj.value !== undefined) {
    try {
      return JSON.stringify(obj.value);
    } catch {
      return String(obj.value);
    }
  }
  return obj.type ?? '';
}

function formatLocation(frame?: CallFrameLike): string | undefined {
  if (!frame?.url) return undefined;
  const line = typeof frame.lineNumber === 'number' ? frame.lineNumber + 1 : undefined;
  const col = typeof frame.columnNumber === 'number' ? frame.columnNumber + 1 : undefined;
  return line !== undefined
    ? `${frame.url}:${line}${col !== undefined ? `:${col}` : ''}`
    : frame.url;
}

function normalizeHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] = typeof v === 'string' ? v : String(v ?? '');
  }
  return out;
}

function redactHeaders(
  headers: Record<string, string> | undefined,
  includeAuthHeaders: boolean,
): Record<string, string> {
  if (!headers) return {};
  if (includeAuthHeaders) return { ...headers };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = REDACTED_HEADER_NAMES.has(k.toLowerCase()) ? '[redacted]' : v;
  }
  return out;
}

function isIgnoredUrl(url: string): boolean {
  return (
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    url.startsWith('chrome-extension:')
  );
}

function isFavicon404(url: string, status?: number): boolean {
  if (status !== 404) return false;
  try {
    return new URL(url).pathname.endsWith('/favicon.ico');
  } catch {
    return url.includes('/favicon.ico');
  }
}

function shortPath(url: string): string {
  try {
    const u = new URL(url);
    const p = u.pathname || '/';
    return p.length > 32 ? `${p.slice(0, 29)}…` : p;
  } catch {
    const noQuery = url.split('?')[0] ?? url;
    return noQuery.length > 32 ? `${noQuery.slice(0, 29)}…` : noQuery;
  }
}

function isTextMime(mimeType: string): boolean {
  return /text|json|xml|javascript|html|csv|urlencoded|svg/i.test(mimeType);
}

export class TabDiagnosticsTracker {
  private readonly states = new Map<number, TabDiagnosticsState>();

  constructor(private readonly transport: CdpTransport) {
    this.transport.onEvent?.((ev) => {
      this.handleCdpEvent(ev.tabId, ev.method, ev.params, ev.sessionId);
    });
  }

  private getOrCreate(tabId: number): TabDiagnosticsState {
    let st = this.states.get(tabId);
    if (!st) {
      st = {
        nextConsoleSeq: 1,
        nextNetworkId: 1,
        nextNetworkErrorSeq: 1,
        console: [],
        network: [],
        networkByCdpId: new Map(),
      };
      this.states.set(tabId, st);
    }
    return st;
  }

  private pushConsole(st: TabDiagnosticsState, entry: Omit<ConsoleEntry, 'seq'>): void {
    const full: ConsoleEntry = { ...entry, seq: st.nextConsoleSeq++ };
    st.console.push(full);
    if (st.console.length > MAX_CONSOLE_ENTRIES) {
      st.console.splice(0, st.console.length - MAX_CONSOLE_ENTRIES);
    }
  }

  private markNetworkError(st: TabDiagnosticsState, entry: InternalNetworkEntry): void {
    if (entry.errorFlagged) return;
    if (isFavicon404(entry.url, entry.status)) return;
    entry.errorFlagged = true;
    entry.errorSeq = st.nextNetworkErrorSeq++;
  }

  private handleCdpEvent(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): void {
    const p = params ?? {};
    if (method === 'Runtime.consoleAPICalled') {
      const st = this.getOrCreate(tabId);
      const args = Array.isArray(p.args) ? (p.args as RemoteObjectLike[]) : [];
      const text = args.map(formatRemoteObject).join(' ').slice(0, 2000);
      const stackFrames = (p.stackTrace as { callFrames?: CallFrameLike[] } | undefined)
        ?.callFrames;
      this.pushConsole(st, {
        type: normalizeConsoleType(typeof p.type === 'string' ? p.type : undefined),
        text,
        location: formatLocation(stackFrames?.[0]),
        timestamp: typeof p.timestamp === 'number' ? Math.round(p.timestamp) : Date.now(),
      });
      return;
    }

    if (method === 'Runtime.exceptionThrown') {
      const st = this.getOrCreate(tabId);
      const details = (p.exceptionDetails ?? {}) as {
        text?: string;
        url?: string;
        lineNumber?: number;
        columnNumber?: number;
        exception?: RemoteObjectLike;
        stackTrace?: { callFrames?: CallFrameLike[] };
      };
      const primary =
        formatRemoteObject(details.exception) || details.text || 'Uncaught exception';
      const frames = details.stackTrace?.callFrames?.slice(0, 3) ?? [];
      const stackLines = frames
        .map((f) => `  at ${f.functionName || '(anonymous)'} (${formatLocation(f) ?? 'unknown'})`)
        .join('\n');
      const location =
        formatLocation(frames[0]) ??
        (details.url
          ? `${details.url}:${(details.lineNumber ?? 0) + 1}:${(details.columnNumber ?? 0) + 1}`
          : undefined);
      this.pushConsole(st, {
        type: 'uncaught',
        text: stackLines ? `${primary}\n${stackLines}` : primary,
        location,
        timestamp: typeof p.timestamp === 'number' ? Math.round(p.timestamp) : Date.now(),
      });
      return;
    }

    if (method === 'Network.requestWillBeSent') {
      const req = (p.request ?? {}) as {
        url?: string;
        method?: string;
        headers?: Record<string, unknown>;
        postData?: string;
      };
      const url = typeof req.url === 'string' ? req.url : '';
      const cdpRequestId = typeof p.requestId === 'string' ? p.requestId : '';
      if (!cdpRequestId || !url || isIgnoredUrl(url)) return;

      const st = this.getOrCreate(tabId);
      const key = `${sessionId ?? ''}:${cdpRequestId}`;
      const entry: InternalNetworkEntry = {
        id: st.nextNetworkId++,
        cdpRequestId,
        sessionId,
        method: typeof req.method === 'string' ? req.method : 'GET',
        url,
        resourceType: typeof p.type === 'string' ? p.type : 'Other',
        timestamp: Date.now(),
        startMonotonic: typeof p.timestamp === 'number' ? p.timestamp : undefined,
        requestHeaders: normalizeHeaders(req.headers),
        postData: typeof req.postData === 'string' ? req.postData.slice(0, 8000) : undefined,
      };
      st.network.push(entry);
      st.networkByCdpId.set(key, entry);
      if (st.network.length > MAX_NETWORK_ENTRIES) {
        const evicted = st.network.splice(0, st.network.length - MAX_NETWORK_ENTRIES);
        for (const old of evicted) {
          st.networkByCdpId.delete(`${old.sessionId ?? ''}:${old.cdpRequestId}`);
        }
      }
      return;
    }

    if (method === 'Network.responseReceived') {
      const cdpRequestId = typeof p.requestId === 'string' ? p.requestId : '';
      if (!cdpRequestId) return;
      const st = this.states.get(tabId);
      const entry = st?.networkByCdpId.get(`${sessionId ?? ''}:${cdpRequestId}`);
      if (!st || !entry) return;
      const resp = (p.response ?? {}) as {
        status?: number;
        statusText?: string;
        mimeType?: string;
        headers?: Record<string, unknown>;
      };
      if (typeof resp.status === 'number') entry.status = resp.status;
      if (typeof resp.statusText === 'string') entry.statusText = resp.statusText;
      if (typeof resp.mimeType === 'string') entry.mimeType = resp.mimeType;
      if (resp.headers) entry.responseHeaders = normalizeHeaders(resp.headers);
      if (typeof p.type === 'string') entry.resourceType = p.type;
      if (entry.status !== undefined && entry.status >= 400) {
        this.markNetworkError(st, entry);
      }
      return;
    }

    if (method === 'Network.loadingFinished') {
      const cdpRequestId = typeof p.requestId === 'string' ? p.requestId : '';
      if (!cdpRequestId) return;
      const st = this.states.get(tabId);
      const entry = st?.networkByCdpId.get(`${sessionId ?? ''}:${cdpRequestId}`);
      if (!entry) return;
      if (typeof p.encodedDataLength === 'number') entry.bytes = p.encodedDataLength;
      if (typeof p.timestamp === 'number' && entry.startMonotonic !== undefined) {
        entry.durationMs = Math.max(0, Math.round((p.timestamp - entry.startMonotonic) * 1000));
      }
      return;
    }

    if (method === 'Network.loadingFailed') {
      const cdpRequestId = typeof p.requestId === 'string' ? p.requestId : '';
      if (!cdpRequestId) return;
      const st = this.states.get(tabId);
      const entry = st?.networkByCdpId.get(`${sessionId ?? ''}:${cdpRequestId}`);
      if (!st || !entry) return;
      const canceled = p.canceled === true;
      entry.failed =
        typeof p.errorText === 'string' && p.errorText
          ? p.errorText
          : canceled
            ? 'canceled'
            : 'failed';
      if (typeof p.timestamp === 'number' && entry.startMonotonic !== undefined) {
        entry.durationMs = Math.max(0, Math.round((p.timestamp - entry.startMonotonic) * 1000));
      }
      if (!canceled) {
        this.markNetworkError(st, entry);
      }
    }
  }

  snapshotWatermark(tabId: number): DiagnosticWatermark {
    const st = this.states.get(tabId);
    if (!st) return { consoleSeq: 0, networkErrorSeq: 0 };
    return {
      consoleSeq: st.nextConsoleSeq - 1,
      networkErrorSeq: st.nextNetworkErrorSeq - 1,
    };
  }

  getAlertsSince(
    tabId: number,
    watermark: DiagnosticWatermark,
  ): DiagnosticAlert | undefined {
    const st = this.states.get(tabId);
    if (!st) return undefined;

    const newErrors = st.console.filter(
      (c) => c.seq > watermark.consoleSeq && (c.type === 'error' || c.type === 'uncaught'),
    );
    const newFailed = st.network.filter(
      (n) => n.errorFlagged && (n.errorSeq ?? 0) > watermark.networkErrorSeq,
    );

    if (newErrors.length === 0 && newFailed.length === 0) return undefined;

    const parts: string[] = [];
    if (newErrors.length > 0) {
      parts.push(`${newErrors.length} error${newErrors.length > 1 ? 's' : ''}`);
    }
    if (newFailed.length > 0) {
      const sample = newFailed
        .slice(0, 2)
        .map((n) =>
          n.status !== undefined
            ? `${n.status} ${n.method} ${shortPath(n.url)}`
            : n.failed || `err ${shortPath(n.url)}`,
        )
        .join(', ');
      parts.push(
        `${newFailed.length} failed req${newFailed.length > 1 ? 's' : ''} (${sample})`,
      );
    }

    return {
      errorCount: newErrors.length,
      failedRequestCount: newFailed.length,
      summary: parts.join(', '),
    };
  }

  getConsole(
    tabId: number,
    opts: { errorsOnly?: boolean; filter?: string; limit?: number; clear?: boolean } = {},
  ): ConsoleEntry[] {
    const st = this.states.get(tabId);
    if (!st) return [];
    const needle = opts.filter?.trim().toLowerCase();
    const limit = Math.max(1, Math.min(opts.limit ?? 50, MAX_CONSOLE_ENTRIES));
    const filtered = st.console.filter((entry) => {
      if (opts.errorsOnly && entry.type !== 'error' && entry.type !== 'uncaught') {
        return false;
      }
      if (
        needle &&
        !entry.text.toLowerCase().includes(needle) &&
        !(entry.location?.toLowerCase().includes(needle) ?? false)
      ) {
        return false;
      }
      return true;
    });
    const out = filtered.slice(-limit);
    if (opts.clear) {
      st.console = [];
    }
    return out;
  }

  listNetwork(
    tabId: number,
    opts: {
      includeStatic?: boolean;
      errorsOnly?: boolean;
      filter?: string;
      limit?: number;
      clear?: boolean;
    } = {},
  ): NetworkEntrySummary[] {
    const st = this.states.get(tabId);
    if (!st) return [];
    const needle = opts.filter?.trim().toLowerCase();
    const limit = Math.max(1, Math.min(opts.limit ?? 50, MAX_NETWORK_ENTRIES));
    const filtered = st.network.filter((entry) => {
      if (!opts.includeStatic && STATIC_RESOURCE_TYPES.has(entry.resourceType.toLowerCase())) {
        return false;
      }
      if (
        opts.errorsOnly &&
        !(entry.failed && entry.failed !== 'canceled') &&
        !(entry.status !== undefined && entry.status >= 400)
      ) {
        return false;
      }
      if (needle && !entry.url.toLowerCase().includes(needle)) {
        return false;
      }
      return true;
    });
    const out = filtered.slice(-limit).map((n) => ({
      id: n.id,
      method: n.method,
      url: n.url,
      resourceType: n.resourceType,
      ...(n.status !== undefined ? { status: n.status } : {}),
      ...(n.statusText ? { statusText: n.statusText } : {}),
      ...(n.failed ? { failed: n.failed } : {}),
      ...(n.durationMs !== undefined ? { durationMs: n.durationMs } : {}),
      ...(n.bytes !== undefined ? { bytes: n.bytes } : {}),
      timestamp: n.timestamp,
    }));
    if (opts.clear) {
      st.network = [];
      st.networkByCdpId.clear();
    }
    return out;
  }

  async getNetworkDetail(
    tabId: number,
    requestId: number,
    opts: {
      includeBody?: boolean;
      includeAuthHeaders?: boolean;
      maxChars?: number;
    } = {},
  ): Promise<NetworkEntryDetail> {
    const st = this.states.get(tabId);
    const entry = st?.network.find((n) => n.id === requestId);
    if (!entry) {
      throw new Error(`No network request #${requestId} recorded for tab ${tabId}.`);
    }

    const detail: NetworkEntryDetail = {
      id: entry.id,
      method: entry.method,
      url: entry.url,
      resourceType: entry.resourceType,
      ...(entry.status !== undefined ? { status: entry.status } : {}),
      ...(entry.statusText ? { statusText: entry.statusText } : {}),
      ...(entry.failed ? { failed: entry.failed } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      ...(entry.bytes !== undefined ? { bytes: entry.bytes } : {}),
      ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
      timestamp: entry.timestamp,
      requestHeaders: redactHeaders(entry.requestHeaders, Boolean(opts.includeAuthHeaders)),
      ...(entry.responseHeaders
        ? {
            responseHeaders: redactHeaders(
              entry.responseHeaders,
              Boolean(opts.includeAuthHeaders),
            ),
          }
        : {}),
      ...(entry.postData !== undefined ? { postData: entry.postData } : {}),
    };

    if (opts.includeBody) {
      const maxChars = Math.max(1, Math.min(opts.maxChars ?? 10_000, 50_000));
      try {
        const res = await this.transport.send<{
          body?: string;
          base64Encoded?: boolean;
        }>(
          tabId,
          'Network.getResponseBody',
          { requestId: entry.cdpRequestId },
          entry.sessionId,
        );
        const rawBody = res?.body ?? '';
        const mime = entry.mimeType ?? '';
        if (res?.base64Encoded && !isTextMime(mime)) {
          const byteLen = Buffer.from(rawBody, 'base64').byteLength;
          detail.bodyNote = `(binary: ${mime || 'application/octet-stream'}, ${byteLen} bytes)`;
        } else {
          const text = res?.base64Encoded
            ? Buffer.from(rawBody, 'base64').toString('utf8')
            : rawBody;
          if (text.length > maxChars) {
            detail.body = `${text.slice(0, maxChars)}\n… (truncated at ${maxChars} of ${text.length} chars)`;
            detail.bodyTruncated = true;
          } else {
            detail.body = text;
          }
        }
      } catch (err) {
        detail.bodyNote = `(body unavailable: ${err instanceof Error ? err.message : String(err)})`;
      }
    }

    return detail;
  }

  clearTab(tabId: number): void {
    this.states.delete(tabId);
  }
}
