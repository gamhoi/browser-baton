import type { ObscuredByInfo, RefEntry } from '../shared/protocol.js';
import type { CdpTransport } from './cdp.js';

export interface ActionablePointResult {
  actionable: boolean;
  x?: number;
  y?: number;
  objectId?: string;
  reason?: string;
  obscuredBy?: ObscuredByInfo;
}

export function quadCentroid(quad: number[]): { x: number; y: number } {
  // Quad has 8 numbers: [x0, y0, x1, y1, x2, y2, x3, y3]
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
  return { x, y };
}

export function sampleQuadPoints(quad: number[]): Array<{ x: number; y: number }> {
  const center = quadCentroid(quad);
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const w = maxX - minX;
  const h = maxY - minY;
  if (w < 4 || h < 4) return [center];

  return [
    center,
    { x: minX + w * 0.25, y: center.y },
    { x: minX + w * 0.75, y: center.y },
    { x: center.x, y: minY + h * 0.25 },
    { x: center.x, y: minY + h * 0.75 },
  ];
}

export async function resolveElementObjectId(
  transport: CdpTransport,
  tabId: number,
  entry: RefEntry,
): Promise<string | null> {
  try {
    const resolved = await transport.send<{ object?: { objectId?: string } }>(
      tabId,
      'DOM.resolveNode',
      { backendNodeId: entry.backendNodeId },
      entry.sessionId,
    );
    return resolved.object?.objectId ?? null;
  } catch {
    return null;
  }
}

const VISIBILITY_CHECK_FN = `function(allowDisabled) {
  if (!this.isConnected) return { ok: false, reason: 'element_detached' };
  const view = this.ownerDocument && this.ownerDocument.defaultView;
  let cur = this;
  while (cur) {
    if (cur && cur.nodeType === 1) {
      const isInert = 'inert' in cur ? cur.inert === true : cur.hasAttribute('inert');
      if (isInert || cur.hasAttribute('hidden')) {
        return { ok: false, reason: 'element_inert_or_hidden' };
      }
      const style = view && view.getComputedStyle ? view.getComputedStyle(cur) : null;
      if (style) {
        if (style.display === 'none') {
          return { ok: false, reason: 'element_hidden' };
        }
        if (
          cur === this &&
          (style.visibility === 'hidden' || style.visibility === 'collapse')
        ) {
          return { ok: false, reason: 'element_hidden' };
        }
      }
      if (cur === this && !allowDisabled) {
        if (
          (cur.matches && cur.matches(':disabled')) ||
          cur.getAttribute('aria-disabled') === 'true'
        ) {
          return { ok: false, reason: 'element_disabled' };
        }
      }
    }
    const root = cur.getRootNode ? cur.getRootNode() : null;
    cur =
      cur.assignedSlot ||
      cur.parentElement ||
      (root && root.nodeType === 11 && root.host ? root.host : null);
  }
  return { ok: true };
}`;

const HIT_TEST_PROBE_FN = `function(points, labelFallbackOnly, allowLabelFallback) {
  const target = this;
  const ownerDoc = target && target.ownerDocument;
  if (!ownerDoc) return { hit: false };

  function targetRootForHost(host) {
    let node = target;
    for (let s = 0; node && s < 32; s++) {
      let root = null;
      try {
        root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      } catch {
        return null;
      }
      if (!root || !root.host) return null;
      if (root.host === host) return root;
      node = root.host;
    }
    return null;
  }

  function slottedTextSlotAt(host, px, py) {
    try {
      const children = host.childNodes;
      const count = Math.min(Number(children && children.length) || 0, 64);
      for (let i = 0; i < count; i++) {
        const child = children[i];
        if (!child || child.nodeType !== 3 || !child.assignedSlot) continue;
        const range = ownerDoc.createRange();
        range.selectNodeContents(child);
        const rects = range.getClientRects();
        const rectCount = Math.min(Number(rects && rects.length) || 0, 16);
        for (let r = 0; r < rectCount; r++) {
          const rect = rects[r];
          if (px >= rect.left && px <= rect.right && py >= rect.top && py <= rect.bottom) {
            return child.assignedSlot;
          }
        }
      }
    } catch {}
    return null;
  }

  function deepestHitAt(doc, px, py) {
    let root = doc;
    let top = null;
    for (let s = 0; s < 32; s++) {
      const rawList = root.elementsFromPoint ? root.elementsFromPoint(px, py) : [];
      const list = rawList
        ? Array.from(rawList).filter((el) => el && el.id !== '__baton_takeover_host__')
        : [];
      if (list.length === 0) {
        if (s > 0 && top) {
          top = slottedTextSlotAt(top, px, py) || top;
        }
        break;
      }
      const el = list[0];
      if (el === top) {
        top = slottedTextSlotAt(el, px, py) || el;
        break;
      }
      top = el;
      const sr = el.shadowRoot || targetRootForHost(el);
      if (!sr) {
        top = slottedTextSlotAt(el, px, py) || el;
        break;
      }
      root = sr;
    }
    return top;
  }

  function composedParent(node) {
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
    return root && root.host ? root.host : null;
  }

  function reachesTarget(hit) {
    for (let node = hit, i = 0; node && i < 1024; i++) {
      if (node === target) return true;
      node = composedParent(node);
    }
    return false;
  }

  function closestComposedLabel(hit) {
    for (let node = hit, i = 0; node && i < 1024; i++) {
      if ((node.tagName || '').toUpperCase() === 'LABEL') return node;
      node = composedParent(node);
    }
    return null;
  }

  function targetIsDisabled() {
    try {
      return (
        Boolean(target.disabled) ||
        (typeof target.matches === 'function' && target.matches(':disabled')) ||
        target.getAttribute('aria-disabled') === 'true'
      );
    } catch {
      return true;
    }
  }

  function isInteractiveControl(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = (node.tagName || '').toUpperCase();
    return (
      tag === 'A' ||
      tag === 'BUTTON' ||
      tag === 'DETAILS' ||
      tag === 'EMBED' ||
      tag === 'IFRAME' ||
      tag === 'INPUT' ||
      tag === 'OBJECT' ||
      tag === 'SELECT' ||
      tag === 'SUMMARY' ||
      tag === 'TEXTAREA' ||
      ((tag === 'AUDIO' || tag === 'VIDEO') && node.controls) ||
      (tag === 'IMG' && Boolean(node.useMap)) ||
      Boolean(node.isContentEditable)
    );
  }

  function inComposedSubtree(node, ancestor) {
    for (let cur = node, i = 0; cur && i < 1024; i++) {
      if (cur === ancestor) return true;
      cur = composedParent(cur);
    }
    return false;
  }

  function isExactTargetLabel(hit) {
    const label = closestComposedLabel(hit);
    if (!label) return false;
    try {
      if (label.control !== target || targetIsDisabled()) return false;
      for (let node = hit, i = 0; node && node !== label && i < 1024; i++) {
        if (isInteractiveControl(node)) return false;
        node = composedParent(node);
      }
      return true;
    } catch {
      return false;
    }
  }

  function isSameDestinationLinkOverlay(hit, px, py) {
    if (!allowLabelFallback || !hit || hit === target || targetIsDisabled()) return false;
    try {
      if ((target.tagName || '').toUpperCase() !== 'A') return false;
      const targetHref = String(target.href || '');
      if (
        !targetHref ||
        !(targetHref.startsWith('https://') || targetHref.startsWith('http://'))
      ) {
        return false;
      }
      let cover = null;
      for (let node = hit, i = 0; node && i < 64; i++) {
        const tag = (node.tagName || '').toUpperCase();
        if (tag === 'A' && typeof node.hasAttribute === 'function' && node.hasAttribute('href')) {
          cover = node;
          break;
        }
        if (isInteractiveControl(node)) return false;
        node = composedParent(node);
      }
      if (!cover || cover === target) return false;
      const decorative =
        (typeof cover.getAttribute === 'function' && cover.getAttribute('aria-hidden') === 'true') ||
        (typeof cover.tabIndex === 'number' && cover.tabIndex < 0);
      if (!decorative) return false;
      if (String(cover.href || '') !== targetHref) return false;
      if (String(cover.target || '') !== String(target.target || '')) return false;
      if (cover.hasAttribute('download') !== target.hasAttribute('download')) return false;
      if (String(cover.getAttribute('download') || '') !== String(target.getAttribute('download') || '')) {
        return false;
      }
      const root = typeof target.getRootNode === 'function' ? target.getRootNode() : ownerDoc;
      if (!root || typeof root.elementsFromPoint !== 'function') return false;
      const stack = Array.from(root.elementsFromPoint(px, py)).filter(
        (el) => el && el.id !== '__baton_takeover_host__',
      );
      if (stack.length < 2) return false;
      let sawHit = false;
      const limit = Math.min(stack.length, 24);
      for (let i = 0; i < limit; i++) {
        const el = stack[i];
        if (!sawHit) {
          if (el === hit) sawHit = true;
          continue;
        }
        if (reachesTarget(el)) return true;
        if (
          el === cover ||
          (typeof cover.contains === 'function' && cover.contains(el)) ||
          (el !== ownerDoc.body &&
            el !== ownerDoc.documentElement &&
            typeof el.contains === 'function' &&
            el.contains(cover) &&
            !el.contains(target))
        ) {
          continue;
        }
        return false;
      }
      return false;
    } catch {
      return false;
    }
  }

  function isCompositeRangeOverlay(hit, px, py) {
    if (!allowLabelFallback || !hit || targetIsDisabled()) return false;
    try {
      if ((hit.tagName || '').toUpperCase() !== 'INPUT') return false;
      if (String(hit.type || '').toLowerCase() !== 'range') return false;
      if (hit.disabled || (typeof hit.matches === 'function' && hit.matches(':disabled'))) {
        return false;
      }
      const container = hit.parentElement;
      if (!container || container === ownerDoc.body || container === ownerDoc.documentElement) {
        return false;
      }
      if (!container.contains(target)) return false;
      const root = typeof target.getRootNode === 'function' ? target.getRootNode() : ownerDoc;
      if (!root || typeof root.elementsFromPoint !== 'function') return false;
      const stack = Array.from(root.elementsFromPoint(px, py)).filter(
        (el) => el && el.id !== '__baton_takeover_host__',
      );
      if (stack.length < 2) return false;
      let sawHit = false;
      const limit = Math.min(stack.length, 16);
      for (let i = 0; i < limit; i++) {
        const el = stack[i];
        if (!sawHit) {
          if (el === hit) sawHit = true;
          continue;
        }
        return reachesTarget(el);
      }
      return false;
    } catch {
      return false;
    }
  }

  const view = ownerDoc.defaultView || window;
  let offsetX = 0;
  let offsetY = 0;
  try {
    let curWin = view;
    for (let d = 0; curWin && curWin.frameElement && d < 16; d++) {
      const fe = curWin.frameElement;
      const rect = fe.getBoundingClientRect();
      offsetX += rect.left + (fe.clientLeft || 0);
      offsetY += rect.top + (fe.clientTop || 0);
      curWin = fe.ownerDocument && fe.ownerDocument.defaultView;
    }
  } catch {}

  let lastTop = null;
  if (!labelFallbackOnly) {
    for (const pt of points) {
      const localX = pt.x - offsetX;
      const localY = pt.y - offsetY;
      if (localX < 0 || localY < 0 || localX > view.innerWidth || localY > view.innerHeight) {
        continue;
      }
      const top = deepestHitAt(ownerDoc, localX, localY);
      if (
        top &&
        (reachesTarget(top) ||
          isExactTargetLabel(top) ||
          isSameDestinationLinkOverlay(top, localX, localY) ||
          isCompositeRangeOverlay(top, localX, localY))
      ) {
        return { hit: true, x: Math.round(pt.x), y: Math.round(pt.y) };
      }
      if (top) lastTop = top;
    }
  }

  const inputType =
    (target.tagName || '').toUpperCase() === 'INPUT'
      ? String(target.type || '').toLowerCase()
      : '';
  if (
    allowLabelFallback &&
    (inputType === 'checkbox' || inputType === 'radio' || inputType === 'file') &&
    !targetIsDisabled()
  ) {
    let labels = [];
    try {
      labels = target.labels ? Array.from(target.labels) : [];
    } catch {
      labels = [];
    }
    for (const label of labels) {
      try {
        if (!label || label.control !== target) continue;
        const view = ownerDoc.defaultView;
        const style = view && view.getComputedStyle ? view.getComputedStyle(label) : null;
        if (
          style &&
          (style.visibility === 'hidden' ||
            style.display === 'none' ||
            style.pointerEvents === 'none')
        ) {
          continue;
        }
        let rects = [];
        try {
          const collection = label.getClientRects ? label.getClientRects() : null;
          const count = Math.min(Number(collection && collection.length) || 0, 8);
          for (let i = 0; i < count; i++) rects.push(collection[i]);
        } catch {}
        if (rects.length === 0 && label.getBoundingClientRect) {
          rects = [label.getBoundingClientRect()];
        }
        const fractions = [
          [0.5, 0.5],
          [0.25, 0.25],
          [0.75, 0.25],
          [0.25, 0.75],
          [0.75, 0.75],
        ];
        for (const rect of rects) {
          if (!rect || !(rect.width > 0) || !(rect.height > 0)) continue;
          for (const [fx, fy] of fractions) {
            const px = rect.left + rect.width * fx;
            const py = rect.top + rect.height * fy;
            if (px < 0 || py < 0 || px > view.innerWidth || py > view.innerHeight) {
              continue;
            }
            const candidate = deepestHitAt(ownerDoc, px, py);
            if (candidate && (reachesTarget(candidate) || isExactTargetLabel(candidate))) {
              const topX = Math.round(px + offsetX);
              const topY = Math.round(py + offsetY);
              return {
                hit: true,
                x: topX,
                y: topY,
                forwardedPoint: { x: topX, y: topY },
              };
            }
          }
        }
      } catch {}
    }
  }

  if (lastTop) {
    const text = (
      lastTop.innerText ||
      (lastTop.getAttribute ? lastTop.getAttribute('aria-label') : '') ||
      ''
    )
      .trim()
      .slice(0, 80);
    return {
      hit: false,
      obscuredBy: {
        tag: String(lastTop.tagName || '').toLowerCase(),
        id: lastTop.id || undefined,
        role: lastTop.getAttribute ? lastTop.getAttribute('role') || undefined : undefined,
        text: text || undefined,
      },
    };
  }
  return { hit: false };
}`;

export async function resolveActionablePoint(
  transport: CdpTransport,
  tabId: number,
  entry: RefEntry,
  options: { allowDisabled?: boolean; allowLabelFallback?: boolean } = {},
): Promise<ActionablePointResult> {
  const objectId = await resolveElementObjectId(transport, tabId, entry);
  if (!objectId) {
    return { actionable: false, reason: 'element_detached' };
  }

  // 1. Check live connection and visibility (without Element.checkVisibility)
  const visCheck = await transport
    .send<{
      result?: { value?: { ok: boolean; reason?: string } };
    }>(
      tabId,
      'Runtime.callFunctionOn',
      {
        objectId,
        arguments: [{ value: Boolean(options.allowDisabled) }],
        functionDeclaration: VISIBILITY_CHECK_FN,
        returnByValue: true,
      },
      entry.sessionId,
    )
    .catch(() => undefined);

  const visVal = visCheck?.result?.value;
  if (visVal && !visVal.ok) {
    return { actionable: false, objectId, reason: visVal.reason ?? 'not_visible' };
  }

  // 2. Scroll into view using DOM.scrollIntoViewIfNeeded, fallback to JS scrollIntoView
  let scrolled = false;
  try {
    await transport.send(
      tabId,
      'DOM.scrollIntoViewIfNeeded',
      { backendNodeId: entry.backendNodeId },
      entry.sessionId,
    );
    scrolled = true;
  } catch {
    scrolled = false;
  }

  if (!scrolled) {
    await transport
      .send(
        tabId,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: `function() {
            if (this.isConnected) {
              Element.prototype.scrollIntoView.call(this, {
                block: 'center',
                inline: 'nearest',
                behavior: 'instant'
              });
            }
          }`,
          returnByValue: true,
        },
        entry.sessionId,
      )
      .catch(() => undefined);
  }

  // 3. Get geometry quads (fallback to boxModel)
  let quads: number[][] = [];
  try {
    const qRes = await transport.send<{ quads?: number[][] }>(
      tabId,
      'DOM.getContentQuads',
      { backendNodeId: entry.backendNodeId },
      entry.sessionId,
    );
    quads = qRes.quads ?? [];
  } catch {
    quads = [];
  }

  if (quads.length === 0) {
    try {
      const box = await transport.send<{ model?: { border?: number[] } }>(
        tabId,
        'DOM.getBoxModel',
        { backendNodeId: entry.backendNodeId },
        entry.sessionId,
      );
      if (box.model?.border && box.model.border.length === 8) {
        quads = [box.model.border];
      }
    } catch {
      // ignore
    }
  }

  const labelFallbackOnly = quads.length === 0;
  const candidates = labelFallbackOnly ? [] : sampleQuadPoints(quads[0]);

  // 4. Occlusion sampling probe + label coordinate forwarding
  const hitProbe = await transport
    .send<{
      result?: {
        value?: {
          hit: boolean;
          x?: number;
          y?: number;
          forwardedPoint?: { x: number; y: number };
          obscuredBy?: ObscuredByInfo;
        };
      };
    }>(
      tabId,
      'Runtime.callFunctionOn',
      {
        objectId,
        arguments: [
          { value: candidates },
          { value: labelFallbackOnly },
          { value: options.allowLabelFallback ?? true },
        ],
        functionDeclaration: HIT_TEST_PROBE_FN,
        returnByValue: true,
      },
      entry.sessionId,
    )
    .catch(() => undefined);

  const probe = hitProbe?.result?.value;
  if (probe?.hit && probe.x !== undefined && probe.y !== undefined) {
    return {
      actionable: true,
      x: probe.x,
      y: probe.y,
      objectId,
    };
  }

  if (labelFallbackOnly) {
    return { actionable: false, objectId, reason: 'no_layout_box' };
  }

  if (probe && !probe.hit) {
    if (probe.obscuredBy) {
      return {
        actionable: false,
        objectId,
        reason: 'obscured',
        obscuredBy: probe.obscuredBy,
      };
    }
    return {
      actionable: false,
      objectId,
      reason: 'no_hit',
    };
  }

  // Fallback to centroid only when the hit-test probe itself was unavailable
  const fallback = quadCentroid(quads[0]);
  return {
    actionable: true,
    x: Math.round(fallback.x),
    y: Math.round(fallback.y),
    objectId,
  };
}

export async function checkElementState(
  transport: CdpTransport,
  tabId: number,
  entry: RefEntry,
  expectedValue?: string,
): Promise<{
  live: boolean;
  visible: boolean;
  disabled: boolean;
  checked?: boolean | null;
  valueMatches: boolean;
  value?: string;
}> {
  const objectId = await resolveElementObjectId(transport, tabId, entry);
  if (!objectId) {
    return { live: false, visible: false, disabled: false, valueMatches: false };
  }

  const res = await transport
    .send<{
      result?: {
        value?: {
          live: boolean;
          visible: boolean;
          disabled: boolean;
          checked?: boolean | null;
          valueMatches: boolean;
          value?: string;
        };
      };
    }>(
      tabId,
      'Runtime.callFunctionOn',
      {
        objectId,
        arguments: [{ value: expectedValue ?? null }],
        functionDeclaration: `function(expected) {
          const element = this;
          if (!element || element.nodeType !== 1 || !element.isConnected || element.ownerDocument !== document) {
            return { live: false, visible: false, disabled: false, valueMatches: false };
          }
          const style = getComputedStyle(element);
          const visible =
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            style.visibility !== 'collapse' &&
            Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
          const disabled = Boolean(
            element.disabled ||
              (element.matches && element.matches(':disabled')) ||
              element.getAttribute('aria-disabled') === 'true'
          );
          const ariaChecked = element.getAttribute('aria-checked');
          const checked = element.matches && element.matches('input[type=checkbox], input[type=radio]')
            ? Boolean(element.checked)
            : ariaChecked === 'true'
              ? true
              : ariaChecked === 'false'
                ? false
                : null;
          const val = typeof element.value === 'string' ? element.value : undefined;
          const valueMatches = expected !== null && val === expected;
          return { live: true, visible, disabled, checked, valueMatches, value: val };
        }`,
        returnByValue: true,
      },
      entry.sessionId,
    )
    .catch(() => undefined);

  return (
    res?.result?.value ?? {
      live: false,
      visible: false,
      disabled: false,
      valueMatches: false,
    }
  );
}

export async function detectBlankTargetClick(
  transport: CdpTransport,
  tabId: number,
  entry: RefEntry,
): Promise<{ opensNewTab: boolean; url?: string }> {
  const objectId = await resolveElementObjectId(transport, tabId, entry);
  if (!objectId) return { opensNewTab: false };

  const res = await transport
    .send<{
      result?: { value?: { opensNewTab: boolean; url?: string } };
    }>(
      tabId,
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: `function() {
          const target = this;
          const doc = target && target.ownerDocument;
          if (!doc) return { opensNewTab: false };
          function parent(node) {
            if (node.assignedSlot) return node.assignedSlot;
            if (node.parentElement) return node.parentElement;
            const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
            return root && root.host ? root.host : null;
          }
          const base = doc.querySelector ? doc.querySelector('base[target]') : null;
          const baseTarget = base ? String(base.getAttribute('target') || '').toLowerCase() : '';
          for (let node = target, i = 0; node && i < 64; i++, node = parent(node)) {
            if (!node || node.nodeType !== 1) continue;
            const tag = (node.tagName || '').toUpperCase();
            if (tag === 'A' || tag === 'AREA') {
              if (node.hasAttribute('download')) return { opensNewTab: false };
              const t = String(node.getAttribute('target') || baseTarget).toLowerCase();
              if (t === '_blank') {
                return { opensNewTab: true, url: node.href || undefined };
              }
              return { opensNewTab: false };
            }
            if ((tag === 'BUTTON' || tag === 'INPUT') && node.hasAttribute('formtarget')) {
              const ft = String(node.getAttribute('formtarget') || '').toLowerCase();
              if (ft === '_blank') return { opensNewTab: true };
            }
            if (tag === 'FORM') {
              const t = String(node.getAttribute('target') || baseTarget).toLowerCase();
              if (t === '_blank') return { opensNewTab: true };
            }
          }
          return { opensNewTab: false };
        }`,
        returnByValue: true,
      },
      entry.sessionId,
    )
    .catch(() => undefined);

  return res?.result?.value ?? { opensNewTab: false };
}
