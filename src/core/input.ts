import type {
  MouseButton,
  OverlayPointerStep,
  PointerMotionProfile,
  RefEntry,
  TypingMode,
} from '../shared/protocol.js';
import { resolveElementObjectId } from './actionability.js';
import type { CdpTransport } from './cdp.js';

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface Point {
  x: number;
  y: number;
}

export function generatePointerPath(
  from: Point,
  to: Point,
  profile: PointerMotionProfile = 'natural',
): Point[] {
  if (profile === 'instant') {
    return [{ x: Math.round(to.x), y: Math.round(to.y) }];
  }

  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  if (dist < 4) {
    return [{ x: Math.round(to.x), y: Math.round(to.y) }];
  }

  const steps =
    profile === 'subtle'
      ? Math.min(8, Math.max(3, Math.round(dist / 90)))
      : Math.min(18, Math.max(6, Math.round(dist / 45)));

  // Slight curve perpendicular to the segment
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const curve = profile === 'subtle' ? 0.04 : 0.1;
  const cx = (from.x + to.x) / 2 - dy * curve;
  const cy = (from.y + to.y) / 2 + dx * curve;

  const pts: Point[] = [];
  for (let i = 1; i <= steps; i++) {
    const rawT = i / steps;
    // Ease in-out cubic
    const t =
      rawT < 0.5
        ? 4 * rawT * rawT * rawT
        : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
    const inv = 1 - t;
    const x = inv * inv * from.x + 2 * inv * t * cx + t * t * to.x;
    const y = inv * inv * from.y + 2 * inv * t * cy + t * t * to.y;
    pts.push({ x: Math.round(x), y: Math.round(y) });
  }
  pts[pts.length - 1] = { x: Math.round(to.x), y: Math.round(to.y) };
  return pts;
}

export async function clickAtPoint(
  transport: CdpTransport,
  tabId: number,
  target: Point,
  fromPoint: Point,
  options: {
    button?: MouseButton;
    clickCount?: number;
    holdMs?: number;
    motionProfile?: PointerMotionProfile;
    sessionId?: string;
  } = {},
): Promise<Point> {
  const button = options.button ?? 'left';
  const clickCount = options.clickCount ?? 1;
  const profile = options.motionProfile ?? 'natural';
  const holdMs =
    options.holdMs !== undefined
      ? Math.max(0, Math.min(15_000, Math.round(options.holdMs)))
      : profile === 'instant'
        ? 10
        : 35;
  const path = generatePointerPath(fromPoint, target, profile);

  const overlaySteps: OverlayPointerStep[] = path.map((pt) => ({
    kind: 'move',
    x: pt.x,
    y: pt.y,
  }));
  overlaySteps.push({ kind: 'down', x: target.x, y: target.y });
  overlaySteps.push({ kind: 'up', x: target.x, y: target.y });

  // Notify overlay cursor best-effort (skip for OOPIF child coordinates)
  if (!options.sessionId) {
    void transport
      .hostCall('overlay.pointer', { tabId, steps: overlaySteps })
      .catch(() => {});
  }

  for (const pt of path) {
    await transport.send(
      tabId,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseMoved',
        x: pt.x,
        y: pt.y,
        button: 'none',
      },
      options.sessionId,
    );
    if (profile !== 'instant') {
      await sleep(profile === 'subtle' ? 6 : 12);
    }
  }

  for (let i = 1; i <= clickCount; i++) {
    await transport.send(
      tabId,
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x: target.x,
        y: target.y,
        button,
        clickCount: i,
      },
      options.sessionId,
    );
    await sleep(holdMs);
    await transport.send(
      tabId,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseReleased',
        x: target.x,
        y: target.y,
        button,
        clickCount: i,
      },
      options.sessionId,
    );
    if (i < clickCount) await sleep(40);
  }

  return { x: target.x, y: target.y };
}

function mouseButtonMask(button: MouseButton): number {
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 1;
}

export async function hoverAtPoint(
  transport: CdpTransport,
  tabId: number,
  target: Point,
  fromPoint: Point,
  options: {
    motionProfile?: PointerMotionProfile;
    sessionId?: string;
  } = {},
): Promise<Point> {
  const profile = options.motionProfile ?? 'natural';
  const path = generatePointerPath(fromPoint, target, profile);

  const overlaySteps: OverlayPointerStep[] = path.map((pt) => ({
    kind: 'move',
    x: pt.x,
    y: pt.y,
  }));
  if (!options.sessionId) {
    void transport
      .hostCall('overlay.pointer', { tabId, steps: overlaySteps })
      .catch(() => {});
  }

  for (const pt of path) {
    await transport.send(
      tabId,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseMoved',
        x: pt.x,
        y: pt.y,
        button: 'none',
        buttons: 0,
      },
      options.sessionId,
    );
    if (profile !== 'instant') {
      await sleep(profile === 'subtle' ? 6 : 12);
    }
  }

  return { x: Math.round(target.x), y: Math.round(target.y) };
}

function interpolateSegment(
  from: Point,
  to: Point,
  profile: PointerMotionProfile,
): Point[] {
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const steps =
    profile === 'instant'
      ? 2
      : profile === 'subtle'
        ? Math.min(10, Math.max(4, Math.round(dist / 40)))
        : Math.min(20, Math.max(6, Math.round(dist / 22)));
  const pts: Point[] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    pts.push({
      x: Math.round(from.x + (to.x - from.x) * t),
      y: Math.round(from.y + (to.y - from.y) * t),
    });
  }
  return pts;
}

export async function dragPointerPath(
  transport: CdpTransport,
  tabId: number,
  waypoints: Point[],
  fromPoint: Point,
  options: {
    button?: MouseButton;
    motionProfile?: PointerMotionProfile;
    stepDelayMs?: number;
    sessionId?: string;
  } = {},
): Promise<Point> {
  if (waypoints.length < 2) {
    throw new Error('dragPointerPath requires at least 2 waypoints.');
  }
  const button = options.button ?? 'left';
  const buttons = mouseButtonMask(button);
  const profile = options.motionProfile ?? 'natural';
  const stepDelayMs =
    options.stepDelayMs ?? (profile === 'instant' ? 0 : profile === 'subtle' ? 8 : 14);

  const startPt = { x: Math.round(waypoints[0].x), y: Math.round(waypoints[0].y) };
  const approachPath = generatePointerPath(fromPoint, startPt, profile);
  const dragPoints: Point[] = [];
  for (let i = 0; i < waypoints.length - 1; i++) {
    const seg = interpolateSegment(waypoints[i], waypoints[i + 1], profile);
    dragPoints.push(...seg);
  }
  const endPt = dragPoints[dragPoints.length - 1] ?? {
    x: Math.round(waypoints[waypoints.length - 1].x),
    y: Math.round(waypoints[waypoints.length - 1].y),
  };

  const overlaySteps: OverlayPointerStep[] = [
    ...approachPath.map((pt) => ({ kind: 'move' as const, x: pt.x, y: pt.y })),
    { kind: 'down', x: startPt.x, y: startPt.y },
    ...dragPoints.map((pt) => ({ kind: 'move' as const, x: pt.x, y: pt.y })),
    { kind: 'up', x: endPt.x, y: endPt.y },
  ];
  if (!options.sessionId) {
    void transport
      .hostCall('overlay.pointer', { tabId, steps: overlaySteps })
      .catch(() => {});
  }

  // 1. Move to start point without pressing
  for (const pt of approachPath) {
    await transport.send(
      tabId,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseMoved',
        x: pt.x,
        y: pt.y,
        button: 'none',
        buttons: 0,
      },
      options.sessionId,
    );
    if (profile !== 'instant') {
      await sleep(profile === 'subtle' ? 6 : 10);
    }
  }

  // 2. Press button down, drag across all interpolated points, always release in finally
  let lastPoint = startPt;
  await transport.send(
    tabId,
    'Input.dispatchMouseEvent',
    {
      type: 'mousePressed',
      x: startPt.x,
      y: startPt.y,
      button,
      buttons,
      clickCount: 1,
    },
    options.sessionId,
  );
  try {
    if (profile !== 'instant') await sleep(20);
    for (const pt of dragPoints) {
      await transport.send(
        tabId,
        'Input.dispatchMouseEvent',
        {
          type: 'mouseMoved',
          x: pt.x,
          y: pt.y,
          button,
          buttons,
        },
        options.sessionId,
      );
      lastPoint = pt;
      if (stepDelayMs > 0) await sleep(stepDelayMs);
    }
    if (profile !== 'instant') await sleep(20);
  } finally {
    await transport
      .send(
        tabId,
        'Input.dispatchMouseEvent',
        {
          type: 'mouseReleased',
          x: lastPoint.x,
          y: lastPoint.y,
          button,
          buttons: 0,
          clickCount: 1,
        },
        options.sessionId,
      )
      .catch(() => {});
  }

  return lastPoint;
}

const NAMED_KEY_MAP: Record<
  string,
  { key: string; code: string; keyCode: number; text?: string }
> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  numpadenter: { key: 'Enter', code: 'NumpadEnter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
};

export function parseKeyChord(chord: string): {
  modifiers: number;
  key: string;
  code: string;
  keyCode: number;
  text?: string;
} {
  const parts = chord.split('+').map((p) => p.trim()).filter(Boolean);
  let modifiers = 0;
  let mainKey = parts[parts.length - 1] ?? chord;

  for (let i = 0; i < parts.length - 1; i++) {
    const mod = parts[i].toLowerCase();
    if (mod === 'alt' || mod === 'option') modifiers |= 1;
    else if (mod === 'ctrl' || mod === 'control') modifiers |= 2;
    else if (mod === 'meta' || mod === 'cmd' || mod === 'command') modifiers |= 4;
    else if (mod === 'shift') modifiers |= 8;
  }

  const lower = mainKey.toLowerCase();
  const named = NAMED_KEY_MAP[lower];
  if (named) {
    return { modifiers, ...named };
  }

  if (mainKey.length === 1) {
    const upper = mainKey.toUpperCase();
    const charCode = upper.charCodeAt(0);
    const code =
      charCode >= 65 && charCode <= 90
        ? `Key${upper}`
        : charCode >= 48 && charCode <= 57
          ? `Digit${upper}`
          : '';
    return {
      modifiers,
      key: mainKey,
      code,
      keyCode: charCode,
      text: modifiers === 0 || modifiers === 8 ? mainKey : undefined,
    };
  }

  return { modifiers, key: mainKey, code: mainKey, keyCode: 0 };
}

export async function pressKeyChord(
  transport: CdpTransport,
  tabId: number,
  chord: string,
  options: { commands?: string[]; sessionId?: string } = {},
): Promise<void> {
  const parsed = parseKeyChord(chord);
  const autoCommands =
    options.commands ??
    (parsed.key.toLowerCase() === 'a' && (parsed.modifiers === 4 || parsed.modifiers === 2)
      ? ['selectAll']
      : undefined);
  await transport.send(
    tabId,
    'Input.dispatchKeyEvent',
    {
      type: parsed.text ? 'keyDown' : 'rawKeyDown',
      key: parsed.key,
      code: parsed.code,
      modifiers: parsed.modifiers,
      windowsVirtualKeyCode: parsed.keyCode,
      nativeVirtualKeyCode: parsed.keyCode,
      ...(parsed.text ? { text: parsed.text, unmodifiedText: parsed.text } : {}),
      ...(autoCommands?.length ? { commands: autoCommands } : {}),
    },
    options.sessionId,
  );
  await transport.send(
    tabId,
    'Input.dispatchKeyEvent',
    {
      type: 'keyUp',
      key: parsed.key,
      code: parsed.code,
      modifiers: parsed.modifiers,
      windowsVirtualKeyCode: parsed.keyCode,
      nativeVirtualKeyCode: parsed.keyCode,
    },
    options.sessionId,
  );
}

export async function fillElement(
  transport: CdpTransport,
  tabId: number,
  entry: RefEntry,
  value: string,
  options: {
    clear?: boolean;
    submit?: boolean;
    typingMode?: TypingMode;
  } = {},
): Promise<{
  observedValue?: string;
  changed: boolean;
  beforeValue?: string;
  refusedReason?: string;
}> {
  const clear = options.clear ?? true;
  const typingMode = options.typingMode ?? 'fast';

  const objectId = await resolveElementObjectId(transport, tabId, entry);
  let beforeValue: string | undefined;
  let isContentEditable = false;
  let resolvedViaWrapper = false;
  let alreadyFocused = false;
  let effectiveObjectId: string | null = objectId;

  const RESOLVE_FIELD_BODY = `
    const textField = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName.toLowerCase();
      if (tag === 'textarea' || el.isContentEditable) return true;
      if (tag !== 'input') return false;
      const type = String(el.type || 'text').toLowerCase();
      return !['button','checkbox','color','file','hidden','image','radio','range','reset','submit'].includes(type);
    };
    let el = this && this.nodeType === 1 ? this : (this && this.parentElement);
    if (!el) return null;
    const hitTag = el.tagName.toLowerCase();
    if (hitTag === 'iframe' || hitTag === 'frame') return { __iframe: true };
    if (textField(el)) {
      if (el.isContentEditable && hitTag !== 'input' && hitTag !== 'textarea') {
        while (el.parentElement && el.parentElement.isContentEditable) {
          el = el.parentElement;
        }
      }
    } else {
      const label = el.closest ? el.closest('label') : null;
      if (label && textField(label.control)) {
        el = label.control;
      } else if (el.querySelectorAll) {
        for (let node = el, depth = 0; node && depth < 4; node = node.parentElement, depth += 1) {
          const fields = Array.from(node.querySelectorAll('input, textarea, [contenteditable]')).filter(textField);
          if (fields.length === 1) { el = fields[0]; break; }
          if (fields.length > 1) return null;
        }
      }
    }
    if (!textField(el)) return null;
    return el;
  `;

  const TEXT_FIELD_PROBE_FN = `function() {
    const resolved = (function() { ${RESOLVE_FIELD_BODY} }).call(this);
    if (resolved && resolved.__iframe) {
      return { valid: false, editable: false, reason: 'iframe_not_editable', contentEditable: false, resolvedViaWrapper: false };
    }
    if (!resolved) {
      return { valid: false, editable: false, reason: 'not_text_field', contentEditable: false, resolvedViaWrapper: false };
    }
    const disabled = Boolean(resolved.disabled || (resolved.matches && resolved.matches(':disabled')));
    if (disabled) {
      return { valid: true, editable: false, reason: 'element_disabled', contentEditable: Boolean(resolved.isContentEditable), resolvedViaWrapper: resolved !== this };
    }
    const readOnly = Boolean(resolved.readOnly);
    if (readOnly) {
      return { valid: true, editable: false, reason: 'element_readonly', contentEditable: Boolean(resolved.isContentEditable), resolvedViaWrapper: resolved !== this };
    }
    const resolvedViaWrapper = resolved !== this;
    if (resolvedViaWrapper && typeof resolved.focus === 'function') {
      resolved.focus({ preventScroll: true });
    }
    const contentEditable = Boolean(resolved.isContentEditable);
    const doc = resolved.ownerDocument || document;
    const root = typeof resolved.getRootNode === 'function' ? resolved.getRootNode() : null;
    const active = root && 'activeElement' in root ? root.activeElement : doc.activeElement;
    let focused = active === resolved || (Boolean(active) && resolved.contains(active));
    if (!focused && contentEditable) {
      const shadowRoots = [];
      for (
        let node = root;
        node && node.nodeType === 11 && node.host;
        node = typeof node.host.getRootNode === 'function' ? node.host.getRootNode() : null
      ) {
        shadowRoots.push(node);
      }
      const sel = typeof doc.getSelection === 'function' ? doc.getSelection() : null;
      let selectionInElement = false;
      if (
        sel &&
        shadowRoots.length > 0 &&
        sel.rangeCount === 1 &&
        typeof sel.getComposedRanges === 'function'
      ) {
        try {
          const composed = sel.getComposedRanges({ shadowRoots })[0] || null;
          selectionInElement = Boolean(
            composed &&
              resolved.contains(composed.startContainer) &&
              resolved.contains(composed.endContainer),
          );
        } catch {}
      } else if (sel && sel.rangeCount > 0 && sel.anchorNode && sel.focusNode) {
        selectionInElement = Boolean(
          resolved.contains(sel.anchorNode) && resolved.contains(sel.focusNode),
        );
      }
      const editingHost =
        active && active.isContentEditable
          ? active
          : doc.activeElement && doc.activeElement.isContentEditable
            ? doc.activeElement
            : null;
      focused = Boolean(
        selectionInElement &&
          ((editingHost && editingHost.contains(resolved)) ||
            (shadowRoots.length > 0 &&
              doc.activeElement === shadowRoots[shadowRoots.length - 1].host)),
      );
    }
    const val = typeof resolved.value === 'string' ? resolved.value : (resolved.textContent || '');
    return { valid: true, editable: true, value: val, contentEditable, resolvedViaWrapper, focused };
  }`;

  try {
    if (objectId) {
      const info = await transport
        .send<{
          result?: {
            value?: {
              valid?: boolean;
              editable?: boolean;
              reason?: string;
              value?: string;
              contentEditable: boolean;
              resolvedViaWrapper?: boolean;
              focused?: boolean;
            };
          };
        }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration: TEXT_FIELD_PROBE_FN,
            returnByValue: true,
          },
          entry.sessionId,
        )
        .catch(() => undefined);
      const val = info?.result?.value;
      if (val && val.editable === false) {
        return {
          changed: false,
          refusedReason: val.reason ?? 'not_editable',
        };
      }
      beforeValue = val?.value;
      isContentEditable = val?.contentEditable ?? false;
      resolvedViaWrapper = val?.resolvedViaWrapper ?? false;
      alreadyFocused = val?.focused ?? false;

      if (resolvedViaWrapper) {
        const innerRes = await transport
          .send<{ result?: { objectId?: string } }>(
            tabId,
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: `function() {
                const resolved = (function() { ${RESOLVE_FIELD_BODY} }).call(this);
                return resolved && !resolved.__iframe ? resolved : null;
              }`,
              returnByValue: false,
            },
            entry.sessionId,
          )
          .catch(() => undefined);
        if (innerRes?.result?.objectId) {
          effectiveObjectId = innerRes.result.objectId;
        }
      }
    }

    if (!resolvedViaWrapper && !alreadyFocused) {
      await transport.send(
        tabId,
        'DOM.focus',
        { backendNodeId: entry.backendNodeId },
        entry.sessionId,
      );
    }

    if (clear) {
      if (effectiveObjectId && !isContentEditable) {
        await transport
          .send(
            tabId,
            'Runtime.callFunctionOn',
            {
              objectId: effectiveObjectId,
              functionDeclaration: `function() {
                const tag = String(this.tagName || '').toLowerCase();
                if ((tag === 'input' || tag === 'textarea') && typeof this.select === 'function') {
                  this.select();
                }
              }`,
              returnByValue: true,
            },
            entry.sessionId,
          )
          .catch(() => {});
      } else if (effectiveObjectId && isContentEditable) {
        await transport
          .send(
            tabId,
            'Runtime.callFunctionOn',
            {
              objectId: effectiveObjectId,
              functionDeclaration: `function() {
                let el = this;
                while (el.parentElement && el.parentElement.isContentEditable) el = el.parentElement;
                if (typeof el.focus === 'function') {
                  el.focus({ preventScroll: true });
                }
                const doc = el.ownerDocument;
                const sel = doc && doc.getSelection ? doc.getSelection() : null;
                if (doc && sel) {
                  const shadowRoots = [];
                  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
                  for (
                    let node = root;
                    node && node.nodeType === 11 && node.host;
                    node = typeof node.host.getRootNode === 'function' ? node.host.getRootNode() : null
                  ) {
                    shadowRoots.push(node);
                  }
                  let selected = false;
                  if (typeof sel.setBaseAndExtent === 'function') {
                    try {
                      sel.setBaseAndExtent(el, 0, el, el.childNodes ? el.childNodes.length : 0);
                      selected = true;
                    } catch {}
                  }
                  let inside = false;
                  if (
                    shadowRoots.length > 0 &&
                    sel.rangeCount === 1 &&
                    typeof sel.getComposedRanges === 'function'
                  ) {
                    try {
                      const composed = sel.getComposedRanges({ shadowRoots })[0] || null;
                      inside = Boolean(
                        composed &&
                          el.contains(composed.startContainer) &&
                          el.contains(composed.endContainer),
                      );
                    } catch {}
                  } else if (sel.anchorNode && sel.focusNode) {
                    inside = Boolean(
                      el.contains(sel.anchorNode) && el.contains(sel.focusNode),
                    );
                  }
                  if ((!selected || !inside) && typeof doc.execCommand === 'function') {
                    try {
                      doc.execCommand('selectAll', false);
                    } catch {}
                  }
                }
              }`,
              returnByValue: true,
            },
            entry.sessionId,
          )
          .catch(() => {});
      }
      const selectAll = process.platform === 'darwin' ? 'Meta+a' : 'Control+a';
      await pressKeyChord(transport, tabId, selectAll, { sessionId: entry.sessionId });
      await pressKeyChord(transport, tabId, 'Backspace', { sessionId: entry.sessionId });
    }

    if (typingMode === 'instant' || value.length > 120) {
      await transport.send(tabId, 'Input.insertText', { text: value }, entry.sessionId);
    } else {
      const delay = typingMode === 'human' ? 28 : 4;
      for (const ch of value) {
        if (ch === '\n') {
          await pressKeyChord(transport, tabId, 'Enter', { sessionId: entry.sessionId });
        } else {
          await transport.send(
            tabId,
            'Input.dispatchKeyEvent',
            {
              type: 'keyDown',
              text: ch,
              unmodifiedText: ch,
              key: ch,
            },
            entry.sessionId,
          );
          await transport.send(
            tabId,
            'Input.dispatchKeyEvent',
            {
              type: 'keyUp',
              key: ch,
            },
            entry.sessionId,
          );
        }
        if (delay > 0) await sleep(delay);
      }
    }

    let observedValue: string | undefined;
    if (effectiveObjectId) {
      const after = await transport
        .send<{ result?: { value?: string } }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId: effectiveObjectId,
            functionDeclaration: `function() {
              if (typeof this.value === 'string') return this.value;
              if (this.isContentEditable) {
                let el = this;
                while (el.parentElement && el.parentElement.isContentEditable) el = el.parentElement;
                return el.textContent || '';
              }
              const inner = this.querySelector && this.querySelector('input, textarea');
              if (inner && typeof inner.value === 'string') return inner.value;
              return this.textContent || '';
            }`,
            returnByValue: true,
          },
          entry.sessionId,
        )
        .catch(() => undefined);
      observedValue = after?.result?.value;
    }

    if (options.submit) {
      await pressKeyChord(transport, tabId, 'Enter', { sessionId: entry.sessionId });
    }

    return {
      beforeValue,
      observedValue,
      changed: observedValue !== beforeValue,
    };
  } finally {
    if (effectiveObjectId && effectiveObjectId !== objectId) {
      await transport
        .send(
          tabId,
          'Runtime.releaseObject',
          { objectId: effectiveObjectId },
          entry.sessionId,
        )
        .catch(() => {});
    }
  }
}

export async function scrollView(
  transport: CdpTransport,
  tabId: number,
  options: {
    direction?: 'up' | 'down' | 'left' | 'right';
    pixels?: number;
    edge?: 'top' | 'bottom';
    x?: number;
    y?: number;
  },
): Promise<{ moved: boolean; left?: number; top?: number }> {
  if (options.edge === 'top' || options.edge === 'bottom') {
    const targetTop =
      options.edge === 'top'
        ? '0'
        : 'Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0)';
    const res = await transport
      .send<{ result?: { value?: { moved?: boolean; left?: number; top?: number } } }>(
        tabId,
        'Runtime.evaluate',
        {
          expression: `new Promise((resolve) => {
            const beforeTop = window.scrollY;
            const beforeLeft = window.scrollX;
            window.scrollTo({ top: ${targetTop}, behavior: 'instant' });
            const finish = () => {
              clearTimeout(timer);
              const afterTop = window.scrollY;
              const afterLeft = window.scrollX;
              resolve({ moved: afterTop !== beforeTop || afterLeft !== beforeLeft, left: afterLeft, top: afterTop });
            };
            const timer = setTimeout(finish, 300);
            if (document.visibilityState === 'hidden' || typeof requestAnimationFrame !== 'function') {
              finish();
              return;
            }
            requestAnimationFrame(finish);
          })`,
          awaitPromise: true,
          returnByValue: true,
        },
      )
      .catch(() => undefined);
    const val = res?.result?.value;
    return {
      moved: Boolean(val?.moved ?? true),
      left: val?.left,
      top: val?.top,
    };
  }

  const dir = options.direction ?? 'down';
  const px = options.pixels ?? 480;
  let deltaX = 0;
  let deltaY = 0;
  if (dir === 'down') deltaY = px;
  else if (dir === 'up') deltaY = -px;
  else if (dir === 'right') deltaX = px;
  else if (dir === 'left') deltaX = -px;

  const ptX = options.x ?? 400;
  const ptY = options.y ?? 300;
  const resolveScrollerScript = `(x, y, dx, dy) => {
    const root = document.scrollingElement || document.documentElement;
    const htmlStyle = document.documentElement ? getComputedStyle(document.documentElement) : null;
    const bodyPropagates = Boolean(
      htmlStyle && htmlStyle.overflowX === 'visible' && htmlStyle.overflowY === 'visible',
    );
    const deepestHitAt = (px, py) => {
      let cur = document.elementFromPoint(px, py);
      for (let i = 0; i < 32 && cur && cur.shadowRoot; i++) {
        const inner = cur.shadowRoot.elementFromPoint
          ? cur.shadowRoot.elementFromPoint(px, py)
          : null;
        if (!inner || inner === cur) break;
        cur = inner;
      }
      return cur;
    };
    const composedParent = (node) => {
      if (!node) return null;
      if (node.assignedSlot) return node.assignedSlot;
      if (node.parentElement) return node.parentElement;
      const r = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      return r && r.host ? r.host : null;
    };
    const overflows = (v) => /(auto|scroll|overlay)/.test(v);
    const canScrollDir = (el, style) => {
      if (!el) return false;
      if (el.tagName === 'BODY' && bodyPropagates) return false;
      if (dy !== 0 && (el === root || overflows(style.overflowY))) {
        const maxTop = el.scrollHeight - el.clientHeight;
        if (maxTop > 0) {
          if (dy > 0 && el.scrollTop < maxTop - 1) return true;
          if (dy < 0 && el.scrollTop > 1) return true;
        }
      }
      if (dx !== 0 && (el === root || overflows(style.overflowX))) {
        const maxLeft = el.scrollWidth - el.clientWidth;
        if (maxLeft > 0) {
          if (dx > 0 && el.scrollLeft < maxLeft - 1) return true;
          if (dx < 0 && el.scrollLeft > 1) return true;
        }
      }
      return false;
    };
    const containsWheel = (el, style) => {
      if (!el || el === root) return false;
      if (dy !== 0 && (style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none')) {
        return overflows(style.overflowY) && el.scrollHeight > el.clientHeight;
      }
      if (dx !== 0 && (style.overscrollBehaviorX === 'contain' || style.overscrollBehaviorX === 'none')) {
        return overflows(style.overflowX) && el.scrollWidth > el.clientWidth;
      }
      return false;
    };
    let element = deepestHitAt(x, y);
    while (element && element !== root) {
      const style = getComputedStyle(element);
      if (canScrollDir(element, style) || containsWheel(element, style)) {
        return element;
      }
      element = composedParent(element);
    }
    return root;
  }`;

  const scrollerObjRes = await transport
    .send<{ result?: { objectId?: string } }>(tabId, 'Runtime.evaluate', {
      expression: `(() => {
        const resolveScroller = ${resolveScrollerScript};
        return resolveScroller(${Math.round(ptX)}, ${Math.round(ptY)}, ${deltaX}, ${deltaY});
      })()`,
      returnByValue: false,
    })
    .catch(() => undefined);
  const scrollerObjectId = scrollerObjRes?.result?.objectId;

  try {
    let beforePos: { left: number; top: number } | null = null;
    if (scrollerObjectId) {
      const beforeRes = await transport
        .send<{ result?: { value?: { left: number; top: number } | null } }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId: scrollerObjectId,
            functionDeclaration: `function() {
              if (!this) return null;
              return { left: this.scrollLeft, top: this.scrollTop };
            }`,
            returnByValue: true,
          },
        )
        .catch(() => undefined);
      beforePos = beforeRes?.result?.value ?? null;
    }

    await transport.send(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: ptX,
      y: ptY,
      deltaX,
      deltaY,
    });

    // Settle the same scroller instance until unchanged for 250ms (max 2500ms)
    let afterPos: { left: number; top: number } | null = null;
    if (scrollerObjectId) {
      const afterRes = await transport
        .send<{ result?: { value?: { left: number; top: number } | null } }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId: scrollerObjectId,
            functionDeclaration: `async function() {
              const scroller = this;
              if (!scroller) return null;
              const read = () => ({ left: scroller.scrollLeft, top: scroller.scrollTop });
              const until = performance.now() + 2500;
              let last = read();
              let still = performance.now();
              while (performance.now() < until) {
                await new Promise((r) => setTimeout(r, 50));
                const next = read();
                if (next.left !== last.left || next.top !== last.top) {
                  last = next;
                  still = performance.now();
                } else if (performance.now() - still >= 250) {
                  return next;
                }
              }
              return last;
            }`,
            awaitPromise: true,
            returnByValue: true,
          },
        )
        .catch(() => undefined);
      afterPos = afterRes?.result?.value ?? null;
    }
    if (beforePos && afterPos) {
      return {
        moved: afterPos.left !== beforePos.left || afterPos.top !== beforePos.top,
        left: afterPos.left,
        top: afterPos.top,
      };
    }
    return { moved: true, left: afterPos?.left, top: afterPos?.top };
  } finally {
    if (scrollerObjectId) {
      await transport
        .send(tabId, 'Runtime.releaseObject', { objectId: scrollerObjectId })
        .catch(() => {});
    }
  }
}
