import type { RefEntry } from '../shared/protocol.js';
import { resolveElementObjectId } from './actionability.js';
import type { CdpTransport } from './cdp.js';

export interface CaptureOptions {
  fullPage?: boolean;
  ref?: RefEntry;
  redactPasswords?: boolean;
  waitForImagesMs?: number;
}

export interface CaptureResult {
  base64: string;
  mimeType: 'image/png';
  redactionsPresent: boolean;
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
        clip = { ...rect, scale: 1 };
      }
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
        format: 'png',
        ...(options.fullPage ? { captureBeyondViewport: true } : {}),
        ...(clip ? { clip } : {}),
      },
    );
    return {
      base64: shot.data,
      mimeType: 'image/png',
      redactionsPresent,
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

export interface PdfCaptureOptions {
  printBackground?: boolean;
  preferCssPageSize?: boolean;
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
  });
  return {
    base64: res.data,
    mimeType: 'application/pdf',
    bytes: Buffer.from(res.data, 'base64').byteLength,
  };
}

