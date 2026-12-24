import type { RefEntry } from '../shared/protocol.js';
import { resolveElementObjectId } from './actionability.js';
import type { CdpTransport } from './cdp.js';

export interface CaptureOptions {
  fullPage?: boolean;
  ref?: RefEntry;
  redactPasswords?: boolean;
  waitForImagesMs?: number;
  format?: 'png' | 'jpeg';
  quality?: number;
  maxDimension?: number;
}

export interface CaptureResult {
  base64: string;
  mimeType: 'image/png' | 'image/jpeg';
  redactionsPresent: boolean;
  width?: number;
  height?: number;
}

interface LayoutMetricsForCapture {
  cssVisualViewport?: {
    pageX?: number;
    pageY?: number;
    clientWidth?: number;
    clientHeight?: number;
  };
  visualViewport?: {
    pageX?: number;
    pageY?: number;
    clientWidth?: number;
    clientHeight?: number;
  };
  cssContentSize?: { width?: number; height?: number };
  contentSize?: { width?: number; height?: number };
}

export async function captureScreenshot(
  transport: CdpTransport,
  tabId: number,
  options: CaptureOptions = {},
): Promise<CaptureResult> {
  const redact = options.redactPasswords ?? true;
  const waitMs = options.waitForImagesMs ?? 1200;

  if (waitMs > 0) {
    await transport
      .send(tabId, 'Runtime.evaluate', {
        expression: `(async () => {
          const deadline = Date.now() + ${Math.min(waitMs, 3000)};
          if (document.fonts && document.fonts.ready) {
            await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 400))]);
          }
          const imgs = Array.from(document.querySelectorAll('img')).filter(img => {
            if (!img.isConnected) return false;
            const r = img.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && !img.complete;
          }).slice(0, 12);
          await Promise.race([
            Promise.all(imgs.map(img =>
              img.decode
                ? img.decode().catch(() => img.complete && img.naturalWidth === 0)
                : Promise.resolve()
            )),
            new Promise(r => setTimeout(r, Math.max(0, deadline - Date.now())))
          ]);
          await new Promise(r => {
            const rafWait = Math.max(120, Math.min(400, deadline - Date.now()));
            const timer = setTimeout(r, rafWait);
            if (document.visibilityState === 'hidden' || typeof requestAnimationFrame !== 'function') {
              clearTimeout(timer);
              r();
              return;
            }
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                clearTimeout(timer);
                r();
              });
            });
          });
        })()`,
        awaitPromise: true,
        returnByValue: true,
      })
      .catch(() => {});
  }

  const format = options.format ?? 'png';
  const quality = format === 'jpeg' ? Math.max(10, Math.min(100, options.quality ?? 80)) : undefined;
  const maxDimension = options.maxDimension;

  let dpr = 1;
  if (maxDimension && maxDimension > 0) {
    const dprRes = await transport
      .send<{ result?: { value?: unknown } }>(tabId, 'Runtime.evaluate', {
        expression: 'window.devicePixelRatio || 1',
        returnByValue: true,
      })
      .catch(() => undefined);
    if (typeof dprRes?.result?.value === 'number' && dprRes.result.value > 0) {
      dpr = dprRes.result.value;
    }
  }

  let clip:
    | { x: number; y: number; width: number; height: number; scale: number }
    | undefined;
  if (options.ref) {
    const objectId = await resolveElementObjectId(transport, tabId, options.ref);
    if (objectId) {
      const rectRes = await transport
        .send<{
          result?: {
            value?: { x: number; y: number; width: number; height: number } | null;
          };
        }>(tabId, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function() {
            if (!this.isConnected) return null;
            this.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            const r = this.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return null;
            return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
          }`,
          returnByValue: true,
        })
        .catch(() => undefined);
      const rect = rectRes?.result?.value;
      if (rect) {
        const longest = Math.max(rect.width, rect.height);
        const scale =
          maxDimension && longest > 0 ? Math.min(1, maxDimension / (longest * dpr)) : 1;
        clip = { ...rect, scale };
      }
    }
  } else if (maxDimension && maxDimension > 0) {
    const metrics = await transport
      .send<LayoutMetricsForCapture>(tabId, 'Page.getLayoutMetrics')
      .catch(() => undefined);
    const vv = metrics?.cssVisualViewport ?? metrics?.visualViewport;
    const cs = metrics?.cssContentSize ?? metrics?.contentSize;
    if (options.fullPage && cs?.width && cs?.height) {
      const width = Math.max(1, cs.width);
      const height = Math.max(1, Math.min(cs.height, 16_384));
      const longest = Math.max(width, height);
      clip = {
        x: 0,
        y: 0,
        width,
        height,
        scale: Math.min(1, maxDimension / (longest * dpr)),
      };
    } else if (vv?.clientWidth && vv?.clientHeight) {
      const width = Math.max(1, vv.clientWidth);
      const height = Math.max(1, vv.clientHeight);
      const longest = Math.max(width, height);
      clip = {
        x: Math.max(0, vv.pageX ?? 0),
        y: Math.max(0, vv.pageY ?? 0),
        width,
        height,
        scale: Math.min(1, maxDimension / (longest * dpr)),
      };
    }
  }

  let redactionsPresent = false;
  if (redact) {
    const maskRes = await transport
      .send<{ result?: { value?: number } }>(tabId, 'Runtime.evaluate', {
        expression: `(() => {
          const masked = [];
          for (const el of document.querySelectorAll('input')) {
            const sec = getComputedStyle(el).getPropertyValue('-webkit-text-security');
            if ((el.type === 'password' || (sec && sec !== 'none')) && el.value && el.value.length > 0) {
              el.dataset.__batonPrevColor = el.style.color || '';
              el.dataset.__batonPrevBg = el.style.backgroundColor || '';
              el.style.color = '#111827';
              el.style.backgroundColor = '#111827';
              masked.push(el);
            }
          }
          window.__batonMaskedPasswords = masked;
          return masked.length;
        })()`,
        returnByValue: true,
      })
      .catch(() => undefined);
    redactionsPresent = (maskRes?.result?.value ?? 0) > 0;
  }

  try {
    const shot = await transport.send<{ data: string }>(
      tabId,
      'Page.captureScreenshot',
      {
        format,
        ...(quality !== undefined ? { quality } : {}),
        ...(options.fullPage || options.ref ? { captureBeyondViewport: true } : {}),
        ...(clip ? { clip } : {}),
      },
    );
    const buf = Buffer.from(shot.data, 'base64');
    const parsedDims = readImageDimensions(buf, format);
    return {
      base64: shot.data,
      mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
      redactionsPresent,
      ...(parsedDims
        ? parsedDims
        : clip
          ? {
              width: Math.max(1, Math.round(clip.width * clip.scale * dpr)),
              height: Math.max(1, Math.round(clip.height * clip.scale * dpr)),
            }
          : {}),
    };
  } finally {
    if (redactionsPresent) {
      await transport
        .send(tabId, 'Runtime.evaluate', {
          expression: `(() => {
            const list = window.__batonMaskedPasswords || [];
            for (const el of list) {
              el.style.color = el.dataset.__batonPrevColor || '';
              el.style.backgroundColor = el.dataset.__batonPrevBg || '';
              delete el.dataset.__batonPrevColor;
              delete el.dataset.__batonPrevBg;
            }
            delete window.__batonMaskedPasswords;
          })()`,
          returnByValue: true,
        })
        .catch(() => {});
    }
  }
}

function readImageDimensions(
  buf: Buffer,
  format: 'png' | 'jpeg',
): { width: number; height: number } | null {
  if (format === 'png') {
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return {
        width: buf.readUInt32BE(16),
        height: buf.readUInt32BE(20),
      };
    }
    return null;
  }
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const len = buf.readUInt16BE(offset + 2);
    if (len < 2 || offset + 2 + len > buf.length) break;
    if (marker >= 0xc0 && marker <= 0xc3) {
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + len;
  }
  return null;
}

export interface PdfCaptureOptions {
  printBackground?: boolean;
  preferCssPageSize?: boolean;
  landscape?: boolean;
}

export interface PdfCaptureResult {
  base64: string;
  mimeType: 'application/pdf';
  bytes: number;
}

export async function capturePdf(
  transport: CdpTransport,
  tabId: number,
  options: PdfCaptureOptions = {},
): Promise<PdfCaptureResult> {
  const res = await transport.send<{ data: string }>(tabId, 'Page.printToPDF', {
    printBackground: options.printBackground ?? true,
    preferCSSPageSize: options.preferCssPageSize ?? false,
    ...(options.landscape !== undefined ? { landscape: options.landscape } : {}),
  });
  return {
    base64: res.data,
    mimeType: 'application/pdf',
    bytes: Buffer.from(res.data, 'base64').byteLength,
  };
}

