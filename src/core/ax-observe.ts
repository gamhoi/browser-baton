import type {
  ObservationResult,
  ObservationSignal,
  ObserveTreeMode,
  OopifSessionInfo,
  Viewport,
} from '../shared/protocol.js';
import type { CdpTransport } from './cdp.js';
import type { RefRegistry } from './refs.js';

export interface AXValue {
  type?: string;
  value?: unknown;
}

export interface AXProperty {
  name: string;
  value: AXValue;
}

export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  description?: AXValue;
  properties?: AXProperty[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
  frameId?: string;
}

interface FrameTreeNode {
  frame: {
    id: string;
    url: string;
    name?: string;
    securityOrigin?: string;
    loaderId?: string;
  };
  childFrames?: FrameTreeNode[];
}

interface DOMSnapshotResult {
  documents?: Array<{
    frameId?: number;
    nodes?: {
      backendNodeId?: number[];
      nodeName?: number[];
      attributes?: number[][];
      isClickable?: { index?: number[] };
      inputChecked?: { index?: number[] };
    };
    layout?: {
      nodeIndex?: number[];
      bounds?: number[][];
      styles?: number[][];
    };
  }>;
  strings?: string[];
}

interface LayoutMetricsResult {
  visualViewport?: {
    pageX?: number;
    pageY?: number;
    clientWidth?: number;
    clientHeight?: number;
    scale?: number;
  };
  cssVisualViewport?: {
    pageX?: number;
    pageY?: number;
    clientWidth?: number;
    clientHeight?: number;
    scale?: number;
  };
  contentSize?: {
    width?: number;
    height?: number;
  };
  cssContentSize?: {
    width?: number;
    height?: number;
  };
}

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
]);

const STRUCTURAL_ROLES_WITH_SEMANTICS = new Set([
  'heading',
  'dialog',
  'alertdialog',
  'alert',
  'navigation',
  'main',
  'form',
  'table',
  'row',
  'cell',
  'columnheader',
  'rowheader',
  'img',
  'status',
  'progressbar',
]);

const NOISE_ROLES = new Set([
  'none',
  'presentation',
  'generic',
  'InlineTextBox',
  'LineBreak',
  'StaticText',
  'RootWebArea',
  'WebArea',
]);

function flattenFrames(node?: FrameTreeNode): Array<{ id: string; loaderId?: string }> {
  if (!node) return [];
  const frames: Array<{ id: string; loaderId?: string }> = node.frame?.id
    ? [{ id: node.frame.id, loaderId: node.frame.loaderId }]
    : [];
  for (const child of node.childFrames ?? []) {
    frames.push(...flattenFrames(child));
  }
  return frames;
}

function getProp(node: AXNode, propName: string): unknown {
  const prop = node.properties?.find((p) => p.name === propName);
  return prop?.value?.value;
}

function truncateText(input: string, max = 120): string {
  const collapsed = input
    .replace(/[\u200b\u00ad]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max - 1)}…`;
}

function formatAttrString(
  node: AXNode,
  isClickableFromSnapshot: boolean,
): string[] {
  const attrs: string[] = [];
  const role = String(node.role?.value ?? '');
  const val = node.value?.value;
  if (val !== undefined && val !== null && String(val) !== '') {
    const isPassword = getProp(node, 'inputType') === 'password' || role === 'password';
    attrs.push(`value=${JSON.stringify(isPassword ? '••••••' : truncateText(String(val), 80))}`);
  }
  if (getProp(node, 'focused') === true) attrs.push('focused');
  if (getProp(node, 'disabled') === true) attrs.push('disabled');
  if (getProp(node, 'required') === true) attrs.push('required');
  if (getProp(node, 'readonly') === true) attrs.push('readonly');

  const checked = getProp(node, 'checked');
  if (checked === true || checked === 'true') attrs.push('checked=true');
  else if (checked === 'mixed') attrs.push('checked=mixed');

  const selected = getProp(node, 'selected');
  if (selected === true) attrs.push('selected=true');

  const expanded = getProp(node, 'expanded');
  if (typeof expanded === 'boolean') attrs.push(`expanded=${expanded}`);

  const level = getProp(node, 'level');
  if (role === 'heading' && typeof level === 'number') attrs.push(`level=${level}`);

  if (isClickableFromSnapshot && !INTERACTIVE_ROLES.has(role)) {
    attrs.push('clickable');
  }
  return attrs;
}

export interface ObservePageOptions {
  maxDepth?: number;
  maxLines?: number;
  maxChars?: number;
  offsetLines?: number;
  navSeq?: number;
  mode?: ObserveTreeMode;
  query?: string;
  scopeRef?: string;
}

export interface PageProbeResult {
  url: string;
  title: string;
  signals: ObservationSignal[];
}

export interface ObservedSnapshotBaseline {
  url: string;
  navSeq: number;
  scrollY: number;
  pixelWidth: number;
  pixelHeight: number;
  lines: string[];
}

const PAGE_PROBE_EXPRESSION = `(() => {
  const collectAll = (root) => {
    const out = [];
    if (!root || !root.querySelectorAll) return out;
    for (const el of root.querySelectorAll('*')) {
      out.push(el);
      if (el.shadowRoot) out.push(...collectAll(el.shadowRoot));
    }
    return out;
  };
  const allEls = collectAll(document);
  const inputs = allEls.filter(el => el.tagName === 'INPUT');
  const iframes = allEls.filter(el => el.tagName === 'IFRAME');
  const signals = [];
  const hasPassword = inputs.some(i => i.type === 'password' && (i.offsetParent !== null || (typeof i.checkVisibility === 'function' && i.checkVisibility())));
  if (hasPassword) signals.push({ kind: 'passwordInputPresent' });
  const hasOtp = inputs.some(i =>
    i.autocomplete === 'one-time-code' ||
    /otp|2fa|verification.?code|passcode/i.test((i.name || '') + ' ' + (i.id || '') + ' ' + (i.placeholder || ''))
  );
  if (hasOtp) signals.push({ kind: 'oneTimeCodeInputPresent' });
  const hasCc = inputs.some(i =>
    (i.autocomplete || '').startsWith('cc-') ||
    /card.?number|cvv|cvc/i.test((i.name || '') + ' ' + (i.id || '') + ' ' + (i.placeholder || ''))
  );
  if (hasCc) signals.push({ kind: 'ccNumberInputPresent' });
  const href = location.href.toLowerCase();
  if (/checkout|payment|billing/.test(href)) signals.push({ kind: 'checkoutPage' });
  if (/login|signin|sign-in|auth/.test(href) && hasPassword) signals.push({ kind: 'signInPage' });
  const bodyText = document.body ? document.body.innerText : '';
  const isVisibleFrame = (f) => {
    const st = window.getComputedStyle(f);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') <= 0) {
      return false;
    }
    const r = f.getBoundingClientRect();
    return r.width >= 30 && r.height >= 30;
  };
  const hasCaptchaFrame = iframes.some(
    (f) => /recaptcha|hcaptcha|turnstile/i.test(f.src || '') && isVisibleFrame(f),
  );
  const hasChallengeText =
    bodyText.length < 4000 &&
    /\\b(I am human|Verify you are human|Check the box to continue)\\b/i.test(bodyText);
  if (/checkpoint\\/|\\/captcha|\\/challenge|cf-chl/i.test(href) || hasCaptchaFrame || hasChallengeText) {
    signals.push({ kind: 'botCheck' });
  }
  return { url: location.href, title: document.title || '', signals };
})()`;

export async function probePageSignals(
  transport: CdpTransport,
  tabId: number,
): Promise<PageProbeResult> {
  const res = await transport
    .send<{ result?: { value?: unknown } }>(tabId, 'Runtime.evaluate', {
      expression: PAGE_PROBE_EXPRESSION,
      returnByValue: true,
    })
    .catch(() => undefined);
  const val = res?.result?.value;
  if (!val || typeof val !== 'object') {
    return { url: '', title: '', signals: [] };
  }
  const obj = val as Record<string, unknown>;
  return {
    url: typeof obj.url === 'string' ? obj.url : '',
    title: typeof obj.title === 'string' ? obj.title : '',
    signals: Array.isArray(obj.signals) ? (obj.signals as ObservationSignal[]) : [],
  };
}

function getLineIndent(line: string): number {
  let spaces = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') spaces++;
    else break;
  }
  return spaces;
}

function isFrameHeaderLine(line: string): boolean {
  return line.startsWith('[iframe ') || line.startsWith('[oopif ');
}

function filterLinesByQuery(lines: string[], query: string): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return lines;

  const keep = new Set<number>();
  const ancestorStack: Array<{ indent: number; index: number }> = [];
  let currentFrameHeaderIdx: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isFrameHeaderLine(line)) {
      currentFrameHeaderIdx = i;
      ancestorStack.length = 0;
      continue;
    }

    const indent = getLineIndent(line);
    while (
      ancestorStack.length > 0 &&
      ancestorStack[ancestorStack.length - 1].indent >= indent
    ) {
      ancestorStack.pop();
    }

    if (line.toLowerCase().includes(needle)) {
      if (currentFrameHeaderIdx !== null) keep.add(currentFrameHeaderIdx);
      for (const anc of ancestorStack) keep.add(anc.index);
      keep.add(i);
    }

    ancestorStack.push({ indent, index: i });
  }

  return lines.filter((_, idx) => keep.has(idx));
}

const REF_LINE_REGEX = /\[ref=(e\d+)\]/;

export function computeObservationDelta(
  prev: ObservedSnapshotBaseline | undefined,
  curr: { obs: ObservationResult; navSeq: number; lines: string[] },
): ObservationResult {
  if (!prev || prev.navSeq !== curr.navSeq) {
    return {
      ...curr.obs,
      mode: curr.obs.mode === 'full' ? 'full' : 'interactive',
    };
  }

  const prevByRef = new Map<string, string>();
  const prevNonRef = new Map<string, number>();
  for (const line of prev.lines) {
    const trimmed = line.trim();
    const match = REF_LINE_REGEX.exec(trimmed);
    if (match) {
      prevByRef.set(match[1], trimmed);
    } else {
      prevNonRef.set(trimmed, (prevNonRef.get(trimmed) ?? 0) + 1);
    }
  }

  const currByRef = new Map<string, string>();
  const currNonRef = new Map<string, number>();
  const added: string[] = [];
  const changed: string[] = [];

  for (const line of curr.lines) {
    const trimmed = line.trim();
    const match = REF_LINE_REGEX.exec(trimmed);
    if (match) {
      const ref = match[1];
      currByRef.set(ref, trimmed);
      const prevLine = prevByRef.get(ref);
      if (prevLine === undefined) {
        added.push(line);
      } else if (prevLine !== trimmed) {
        changed.push(line);
      }
    } else {
      const seenCount = (currNonRef.get(trimmed) ?? 0) + 1;
      currNonRef.set(trimmed, seenCount);
      if (seenCount > (prevNonRef.get(trimmed) ?? 0)) {
        added.push(line);
      }
    }
  }

  let removed = 0;
  for (const ref of prevByRef.keys()) {
    if (!currByRef.has(ref)) removed++;
  }
  for (const [line, count] of prevNonRef.entries()) {
    const currCount = currNonRef.get(line) ?? 0;
    if (count > currCount) removed += count - currCount;
  }

  const urlChanged = prev.url !== curr.obs.url;
  const viewportChanged =
    prev.scrollY !== curr.obs.viewport.scrollY ||
    prev.pixelWidth !== curr.obs.viewport.pixelWidth ||
    prev.pixelHeight !== curr.obs.viewport.pixelHeight;

  if (
    added.length === 0 &&
    changed.length === 0 &&
    removed === 0 &&
    !urlChanged
  ) {
    return {
      ...curr.obs,
      mode: 'delta',
      treeText: '',
      totalLines: 0,
      truncated: false,
      nextOffset: undefined,
      deltaSummary: {
        added: 0,
        changed: 0,
        removed: 0,
        unchanged: true,
        urlChanged,
        viewportChanged,
      },
    };
  }

  const changeCount = added.length + changed.length;
  const threshold = Math.max(20, Math.floor(curr.lines.length * 0.45));
  if (changeCount <= 45 && changeCount <= threshold) {
    const deltaLines: string[] = [];
    for (const line of added) deltaLines.push(`+ ${line.trimStart().replace(/^-\s+/, '')}`);
    for (const line of changed) deltaLines.push(`~ ${line.trimStart().replace(/^-\s+/, '')}`);
    if (removed > 0) deltaLines.push(`- (${removed} lines removed)`);
    return {
      ...curr.obs,
      mode: 'delta',
      treeText: deltaLines.join('\n'),
      totalLines: deltaLines.length,
      truncated: false,
      nextOffset: undefined,
      deltaSummary: {
        added: added.length,
        changed: changed.length,
        removed,
        unchanged: false,
        urlChanged,
        viewportChanged,
      },
    };
  }

  return {
    ...curr.obs,
    mode: curr.obs.mode === 'full' ? 'full' : 'interactive',
  };
}

function extractFallbackLabelFromAttrs(
  attrPairs: number[],
  strings: string[],
): string | undefined {
  const byName = new Map<string, string>();
  for (let i = 0; i + 1 < attrPairs.length; i += 2) {
    const k = strings[attrPairs[i]];
    const v = strings[attrPairs[i + 1]];
    if (k && v && v.trim()) {
      byName.set(k.toLowerCase(), v.trim());
    }
  }
  const srcVal = byName.get('src');
  const srcBase = srcVal
    ? srcVal.split('?')[0]?.split('#')[0]?.split('/').filter(Boolean).pop()
    : undefined;

  const candidates = [
    byName.get('aria-label'),
    byName.get('title'),
    byName.get('alt'),
    byName.get('placeholder'),
    byName.get('value'),
    srcBase,
    byName.get('name'),
    byName.get('id'),
  ];
  for (const c of candidates) {
    if (c && c.trim().length > 0) return c.trim();
  }
  return undefined;
}

function countDescendantOptions(
  root: AXNode,
  nodeMap: Map<string, AXNode>,
  seen = new Set<string>(),
): number {
  let count = 0;
  for (const childId of root.childIds ?? []) {
    if (seen.has(childId)) continue;
    seen.add(childId);
    const child = nodeMap.get(childId);
    if (!child) continue;
    const role = String(child.role?.value ?? '');
    if (role === 'option' || role === 'MenuListOption') {
      count++;
    } else {
      count += countDescendantOptions(child, nodeMap, seen);
    }
  }
  return count;
}

export async function observePageWithLines(
  transport: CdpTransport,
  refs: RefRegistry,
  tabId: number,
  options: ObservePageOptions = {},
): Promise<{ obs: ObservationResult; lines: string[]; scopeFound?: boolean }> {
  const maxDepth = options.maxDepth ?? 16;
  const maxLines = Math.max(1, options.maxLines ?? 450);
  const maxChars = Math.max(200, Math.min(options.maxChars ?? 10_000, 75_000));
  const offsetLines = Math.max(0, options.offsetLines ?? 0);
  const mode: ObserveTreeMode = options.mode ?? 'full';
  const hasFilter = Boolean(options.query?.trim() || options.scopeRef);
  const internalCap = hasFilter ? 4000 : Math.min(4000, offsetLines + maxLines + 2000);

  const scopeTarget = options.scopeRef ? refs.resolve(tabId, options.scopeRef) : undefined;
  const scopeMatchKey = scopeTarget
    ? `${scopeTarget.sessionId ?? ''}:${scopeTarget.frameId}:${scopeTarget.backendNodeId}`
    : undefined;

  const generation = refs.beginSnapshot(tabId, options.navSeq);

  const [frameTreeRes, layoutMetrics, pageMeta, snapshotRes] = await Promise.all([
    transport
      .send<{ frameTree?: FrameTreeNode }>(tabId, 'Page.getFrameTree')
      .catch(() => ({ frameTree: undefined })),
    transport
      .send<LayoutMetricsResult>(tabId, 'Page.getLayoutMetrics')
      .catch(() => ({}) as LayoutMetricsResult),
    transport
      .send<{ result?: { value?: PageProbeResult } }>(tabId, 'Runtime.evaluate', {
        expression: PAGE_PROBE_EXPRESSION,
        returnByValue: true,
      })
      .catch(() => undefined),
    transport
      .send<DOMSnapshotResult>(tabId, 'DOMSnapshot.captureSnapshot', {
        computedStyles: ['cursor'],
        includeDOMRects: true,
      })
      .catch(() => undefined),
  ]);

  const frames = flattenFrames(frameTreeRes.frameTree);
  const frameIds = frames.map((f) => f.id);
  const loaderIdByFrameId = new Map<string, string | undefined>(
    frames.map((f) => [f.id, f.loaderId]),
  );
  const mainFrameId = frameTreeRes.frameTree?.frame.id ?? 'main';

  // Build clickable/bounds/attributes lookup from DOMSnapshot first so hidden iframes can be skipped
  const clickableBackendIds = new Set<number>();
  const layoutBackendIds = new Set<number>();
  const visibleLayoutBackendIds = new Set<number>();
  const tagByBackendId = new Map<number, string>();
  const fallbackLabelByBackendId = new Map<number, string>();
  if (snapshotRes?.documents) {
    const strings = snapshotRes.strings ?? [];
    for (const doc of snapshotRes.documents) {
      const backendIds = doc.nodes?.backendNodeId ?? [];
      const nodeNames = doc.nodes?.nodeName ?? [];
      const attrLists = doc.nodes?.attributes ?? [];
      for (let i = 0; i < backendIds.length; i++) {
        const bId = backendIds[i];
        const nameIdx = nodeNames[i];
        if (typeof bId === 'number' && typeof nameIdx === 'number' && strings[nameIdx]) {
          tagByBackendId.set(bId, strings[nameIdx].toLowerCase());
        }
        if (typeof bId === 'number' && Array.isArray(attrLists[i])) {
          const fb = extractFallbackLabelFromAttrs(attrLists[i], strings);
          if (fb) fallbackLabelByBackendId.set(bId, fb);
        }
      }
      for (const idx of doc.nodes?.isClickable?.index ?? []) {
        const bId = backendIds[idx];
        if (typeof bId === 'number') clickableBackendIds.add(bId);
      }
      const layoutIndices = doc.layout?.nodeIndex ?? [];
      const layoutBounds = doc.layout?.bounds ?? [];
      const layoutStyles = doc.layout?.styles ?? [];
      for (let i = 0; i < layoutIndices.length; i++) {
        const nodeIdx = layoutIndices[i];
        const bId = backendIds[nodeIdx];
        if (typeof bId === 'number') {
          layoutBackendIds.add(bId);
          const b = layoutBounds[i];
          if (!b || (b[2] > 0 && b[3] > 0)) {
            visibleLayoutBackendIds.add(bId);
          }
          const styleRow = layoutStyles[i];
          if (Array.isArray(styleRow) && styleRow.length > 0) {
            const cursorStr = strings[styleRow[0]];
            if (cursorStr === 'pointer') {
              clickableBackendIds.add(bId);
            }
          }
        }
      }
    }
  }

  // Fetch AX tree for main frame and visible child frames
  const axByFrame: Array<{
    frameId: string;
    loaderId?: string;
    sessionId?: string;
    url?: string;
    nodes: AXNode[];
    unavailable?: boolean;
  }> = [];
  if (frameIds.length <= 1) {
    const res = await transport.send<{ nodes?: AXNode[] }>(
      tabId,
      'Accessibility.getFullAXTree',
      {},
    );
    axByFrame.push({
      frameId: mainFrameId,
      loaderId: loaderIdByFrameId.get(mainFrameId),
      nodes: res.nodes ?? [],
    });
  } else {
    const results = await Promise.all(
      frameIds.slice(0, 16).map(async (frameId) => {
        const loaderId = loaderIdByFrameId.get(frameId);
        try {
          if (frameId !== mainFrameId && layoutBackendIds.size > 0) {
            const owner = await transport
              .send<{ backendNodeId?: number }>(tabId, 'DOM.getFrameOwner', { frameId })
              .catch(() => undefined);
            if (
              owner?.backendNodeId !== undefined &&
              !visibleLayoutBackendIds.has(owner.backendNodeId)
            ) {
              return { frameId, loaderId, nodes: [] };
            }
          }
          const res = await transport.send<{ nodes?: AXNode[] }>(
            tabId,
            'Accessibility.getFullAXTree',
            { frameId },
          );
          return { frameId, loaderId, nodes: res.nodes ?? [] };
        } catch {
          return { frameId, loaderId, nodes: [], unavailable: frameId !== mainFrameId };
        }
      }),
    );
    axByFrame.push(...results);
  }

  // Also fetch cross-origin OOPIF sessions attached via Target.setAutoAttach
  const oopifSessionsRaw = await transport
    .hostCall('tabs.sessions', { tabId })
    .catch(() => []);
  const oopifSessions = Array.isArray(oopifSessionsRaw)
    ? (oopifSessionsRaw as OopifSessionInfo[])
    : [];
  if (oopifSessions.length > 0) {
    const oopifResults = await Promise.all(
      oopifSessions.slice(0, 8).map(async (s) => {
        if (!s?.sessionId) {
          return { frameId: '', sessionId: undefined, url: undefined, nodes: [], unavailable: false };
        }
        try {
          const res = await transport.send<{ nodes?: AXNode[] }>(
            tabId,
            'Accessibility.getFullAXTree',
            {},
            s.sessionId,
          );
          return {
            frameId: s.targetId || s.sessionId,
            sessionId: s.sessionId,
            url: s.url,
            nodes: res.nodes ?? [],
            unavailable: false,
          };
        } catch {
          return {
            frameId: s.targetId || s.sessionId,
            sessionId: s.sessionId,
            url: s.url,
            nodes: [],
            unavailable: true,
          };
        }
      }),
    );
    axByFrame.push(...oopifResults.filter((r) => r.nodes.length > 0 || r.unavailable));
  }

  const allLines: string[] = [];
  let scopeFound = false;

  for (const { frameId, loaderId, sessionId, url: oopifUrl, nodes, unavailable } of axByFrame) {
    if (unavailable) {
      if (allLines.length < internalCap) {
        allLines.push(
          sessionId
            ? `[oopif sessionId=${sessionId} unavailable]`
            : `[iframe frameId=${frameId} unavailable]`,
        );
      }
      continue;
    }
    if (nodes.length === 0) continue;
    const frameHeader =
      sessionId
        ? `[oopif sessionId=${sessionId} url=${truncateText(oopifUrl || '', 80)}]`
        : frameId !== mainFrameId
          ? `[iframe frameId=${frameId}]`
          : null;
    const beforeLen = allLines.length;

    const nodeMap = new Map<string, AXNode>();
    for (const n of nodes) nodeMap.set(n.nodeId, n);

    const roots = nodes.filter((n) => !n.parentId || !nodeMap.has(n.parentId));
    const visited = new Set<string>();

    const walk = (node: AXNode, depth: number, inScope: boolean) => {
      if (visited.has(node.nodeId)) {
        return;
      }
      visited.add(node.nodeId);

      const bId = node.backendDOMNodeId;
      const nodeKey = bId !== undefined ? `${sessionId ?? ''}:${frameId}:${bId}` : undefined;
      const matchesScopeRoot = Boolean(scopeMatchKey && nodeKey === scopeMatchKey);
      const effectiveInScope = !scopeMatchKey || inScope || matchesScopeRoot;
      if (matchesScopeRoot) scopeFound = true;

      const emitAllowed =
        effectiveInScope && allLines.length < internalCap && depth <= maxDepth;

      const role = String(node.role?.value ?? '');
      const name = truncateText(String(node.name?.value ?? ''), 120);
      const isClickable = !sessionId && bId !== undefined && clickableBackendIds.has(bId);
      const hasLayout =
        Boolean(sessionId) ||
        layoutBackendIds.size === 0 ||
        bId === undefined ||
        layoutBackendIds.has(bId);

      const isInteractive = INTERACTIVE_ROLES.has(role) || isClickable;
      const isSemantic = STRUCTURAL_ROLES_WITH_SEMANTICS.has(role);
      const isHidden = getProp(node, 'hidden') === true;

      const expandedProp = getProp(node, 'expanded');
      const isClosedSelectContainer =
        (role === 'combobox' || role === 'listbox' || role === 'MenuListPopup') &&
        (expandedProp === false ||
          (!sessionId &&
            bId !== undefined &&
            tagByBackendId.get(bId) === 'select' &&
            expandedProp !== true));
      const collapsedOptionCount = isClosedSelectContainer
        ? countDescendantOptions(node, nodeMap)
        : 0;
      const shouldCollapseOptions = collapsedOptionCount > 8;

      let emittedHere = false;
      if (
        !node.ignored &&
        !isHidden &&
        !NOISE_ROLES.has(role) &&
        (isInteractive || (isSemantic && name.length > 0))
      ) {
        let refSuffix = '';
        if (bId !== undefined && (isInteractive || isSemantic)) {
          const ref = refs.register(tabId, {
            frameId,
            loaderId,
            sessionId,
            backendNodeId: bId,
            role,
            name,
            tagName: sessionId ? undefined : tagByBackendId.get(bId),
            value:
              node.value?.value !== undefined ? String(node.value.value) : undefined,
          });
          refSuffix = ` [ref=${ref}]`;
        }

        if (emitAllowed) {
          const attrs = formatAttrString(node, isClickable);
          if (!sessionId && isInteractive && name.length === 0 && bId !== undefined) {
            const fb = fallbackLabelByBackendId.get(bId);
            if (fb) attrs.push(`labelHint=${JSON.stringify(truncateText(fb, 60))}`);
          }
          if (shouldCollapseOptions) {
            attrs.push(`options=${collapsedOptionCount} (collapsed)`);
          }

          const namePart = name ? ` ${JSON.stringify(name)}` : '';
          const attrPart = attrs.length > 0 ? ` (${attrs.join(', ')})` : '';
          const offscreenHint = !hasLayout && isInteractive ? ' [offscreen/no-box]' : '';
          const indentDepth = scopeMatchKey && matchesScopeRoot ? 0 : depth;
          const indent = '  '.repeat(Math.min(indentDepth, 10));
          allLines.push(`${indent}- ${role}${namePart}${refSuffix}${attrPart}${offscreenHint}`);
          emittedHere = true;
        }
      } else if (
        mode === 'full' &&
        emitAllowed &&
        !node.ignored &&
        !isHidden &&
        role === 'StaticText' &&
        name.length > 0 &&
        depth <= 6
      ) {
        const parent = node.parentId ? nodeMap.get(node.parentId) : undefined;
        const parentName = truncateText(String(parent?.name?.value ?? ''), 120);
        if (name !== parentName && name.length >= 2) {
          const indent = '  '.repeat(Math.min(depth, 10));
          allLines.push(`${indent}- text ${JSON.stringify(name)}`);
          emittedHere = true;
        }
      }

      if (shouldCollapseOptions) {
        return;
      }

      const nextDepth = scopeMatchKey && matchesScopeRoot ? 1 : emittedHere ? depth + 1 : depth;
      for (const childId of node.childIds ?? []) {
        const child = nodeMap.get(childId);
        if (child) walk(child, nextDepth, effectiveInScope);
      }
    };

    for (const root of roots) {
      walk(root, 0, false);
    }
    if (frameHeader && allLines.length > beforeLen) {
      allLines.splice(beforeLen, 0, frameHeader);
    }
  }

  const filteredLines = options.query?.trim()
    ? filterLinesByQuery(allLines, options.query)
    : allLines;

  const vv = layoutMetrics.cssVisualViewport ?? layoutMetrics.visualViewport ?? {};
  const cs = layoutMetrics.cssContentSize ?? layoutMetrics.contentSize ?? {};
  const pixelHeight = Math.round(vv.clientHeight ?? 0);
  const contentHeight = Math.round(cs.height ?? 0);

  const viewport: Viewport = {
    deviceScaleFactor: Number(vv.scale ?? 1),
    scrollX: Math.round(vv.pageX ?? 0),
    scrollY: Math.round(vv.pageY ?? 0),
    scrollMaxY: Math.max(0, contentHeight - pixelHeight),
    pixelWidth: Math.round(vv.clientWidth ?? 0),
    pixelHeight,
  };

  const url = pageMeta?.result?.value?.url ?? frameTreeRes.frameTree?.frame.url ?? '';
  const title = pageMeta?.result?.value?.title ?? '';
  const signals = pageMeta?.result?.value?.signals ?? [];

  const totalLines = filteredLines.length;
  const windowLines = filteredLines.slice(offsetLines, offsetLines + maxLines);
  const sliced: string[] = [];
  let usedChars = 0;
  for (const line of windowLines) {
    const extra = sliced.length > 0 ? line.length + 1 : line.length;
    if (sliced.length > 0 && usedChars + extra > maxChars) {
      break;
    }
    sliced.push(line);
    usedChars += extra;
  }
  const truncated = offsetLines + sliced.length < totalLines;
  const nextOffset = truncated ? offsetLines + sliced.length : undefined;

  if (truncated) {
    sliced.push(
      `... [truncated: lines ${offsetLines + 1}-${nextOffset} of ${totalLines}; pass offsetLines=${nextOffset} or query="..." to narrow]`,
    );
  }

  const obs: ObservationResult = {
    tabId,
    url,
    title,
    generation,
    viewport,
    signals,
    treeText: sliced.join('\n'),
    refCount: refs.getRefCount(tabId),
    mode,
    truncated,
    nextOffset,
    totalLines,
  };

  return {
    obs,
    lines: allLines,
    ...(options.scopeRef ? { scopeFound } : {}),
  };
}

export async function observePage(
  transport: CdpTransport,
  refs: RefRegistry,
  tabId: number,
  options: ObservePageOptions = {},
): Promise<ObservationResult> {
  const { obs } = await observePageWithLines(transport, refs, tabId, options);
  return obs;
}
