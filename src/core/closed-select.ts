import type {
  RefEntry,
  SelectRefusedReason,
  TypedReceipt,
} from '../shared/protocol.js';
import { resolveElementObjectId } from './actionability.js';
import type { CdpTransport } from './cdp.js';

export interface ClosedSelectProbe {
  ok: boolean;
  error?: SelectRefusedReason;
  options?: string[];
  already?: boolean;
  value?: string;
  selectedLabel?: string;
  focused?: boolean;
  open?: boolean;
  keyboard?: boolean;
  sharedPrefix?: boolean;
  cycleKey?: string | null;
  cyclePresses?: number | null;
  index?: number;
  label?: string;
  targetValue?: string;
}

const CLOSED_SELECT_PROBE_FN = `function(requested) {
  if (!this || String(this.tagName || '').toLowerCase() !== 'select') {
    return { ok: false, error: 'target_not_native_select' };
  }
  const select = this;
  const options = Array.from(select.options);

  const optionLabel = (opt) => String(opt.label ?? opt.text ?? opt.textContent ?? '');
  const normalizeLabel = (s) =>
    String(s)
      .replace(/[\\u200b\\u00ad]/g, '')
      .replace(/[\\t\\n\\f\\r ]+/g, ' ')
      .trim();
  const folded = (s) => normalizeLabel(s).toLowerCase();
  const isDisabled = (el) => {
    if (!el) return false;
    if (el.disabled || (el.matches && el.matches(':disabled'))) return true;
    const parent = el.parentElement;
    return Boolean(
      parent &&
        parent.tagName &&
        parent.tagName.toLowerCase() === 'optgroup' &&
        parent.disabled,
    );
  };
  const reqStr = String(requested);

  let option = options.find((c) => c.value === reqStr) ?? null;

  const rules = [
    (c) => optionLabel(c) === reqStr,
    (c) => normalizeLabel(optionLabel(c)) === normalizeLabel(reqStr),
    (c) => folded(optionLabel(c)) === folded(reqStr),
    (c) => String(c.value).toLowerCase() === reqStr.toLowerCase(),
    (c) => folded(reqStr) !== '' && folded(optionLabel(c)).startsWith(folded(reqStr)),
  ];

  for (const rule of rules) {
    if (option) break;
    const matches = options.filter(rule);
    if (matches.length === 0) continue;
    if (matches.some((c) => c.value !== matches[0].value)) {
      return {
        ok: false,
        error: 'option_ambiguous',
        options: options.filter((c) => !c.hidden).map((c) => normalizeLabel(optionLabel(c))),
      };
    }
    option =
      matches.find((c) => c.selected) ??
      matches.find((c) => !isDisabled(c) && !c.hidden) ??
      matches[0];
  }

  if (!option) {
    return {
      ok: false,
      error: 'option_not_found',
      options: options.filter((c) => !c.hidden).map((c) => normalizeLabel(optionLabel(c))),
    };
  }

  const root = select.getRootNode ? select.getRootNode() : null;
  const focused = Boolean(root && 'activeElement' in root && root.activeElement === select);
  let open = false;
  try {
    open = select.matches(':open');
  } catch {
    open = false;
  }

  const selectedOptions = options.filter((c) => c.selected);
  if (
    option.selected &&
    select.value === option.value &&
    (!select.multiple || selectedOptions.length === 1)
  ) {
    return {
      ok: true,
      already: true,
      value: select.value,
      selectedLabel: normalizeLabel(optionLabel(option)),
      focused,
      open,
    };
  }

  if (isDisabled(select)) return { ok: false, error: 'select_disabled' };
  if (isDisabled(option)) return { ok: false, error: 'option_disabled' };

  if (select.multiple || select.size > 1 || option.hidden) {
    return {
      ok: true,
      keyboard: false,
      value: select.value,
      targetValue: option.value,
      selectedLabel: normalizeLabel(optionLabel(option)),
      focused,
      open,
    };
  }

  const label = optionLabel(option)
    .replace(/[\\t\\n\\f\\r ]+/g, ' ')
    .replace(/^ | $/g, '');
  const target = folded(optionLabel(option));
  const sharedPrefix = options.some(
    (c) => c !== option && !c.hidden && folded(optionLabel(c)).startsWith(target)
  );

  const unaccented = (text) =>
    String(text).normalize('NFD').replace(/\\p{M}/gu, '').toLowerCase();
  const cycleKey = unaccented(Array.from(label)[0] ?? '');
  const begins = (c) =>
    cycleKey !== '' &&
    !isDisabled(c) &&
    unaccented(normalizeLabel(optionLabel(c))).startsWith(cycleKey);

  let cyclePresses = 0;
  if (!options.some((c) => c.hidden && begins(c))) {
    const from = Math.max(select.selectedIndex, 0);
    const order = [];
    for (let step = 1; step <= options.length; step++) {
      const candidate = options[(from + step) % options.length];
      if (begins(candidate)) order.push(candidate);
    }
    cyclePresses = order.indexOf(option) + 1;
  }

  const navigable = options.filter((c) => !isDisabled(c) && !c.hidden);

  return {
    ok: true,
    keyboard: true,
    sharedPrefix,
    cycleKey: cyclePresses > 0 ? cycleKey : null,
    cyclePresses: cyclePresses > 0 ? cyclePresses : null,
    index: navigable.indexOf(option),
    label,
    targetValue: option.value,
    selectedLabel: label,
    value: select.value,
    focused,
    open,
  };
}`;

function isContextDestroyedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Execution context was destroyed|Cannot find context|No node with given id|Inspected target navigated or closed/i.test(
    msg,
  );
}

async function dispatchCharKey(
  transport: CdpTransport,
  tabId: number,
  char: string,
  sessionId?: string,
): Promise<void> {
  await transport.send(
    tabId,
    'Input.dispatchKeyEvent',
    {
      type: 'keyDown',
      text: char,
      unmodifiedText: char,
      key: char,
    },
    sessionId,
  );
  await transport.send(
    tabId,
    'Input.dispatchKeyEvent',
    {
      type: 'keyUp',
      key: char,
    },
    sessionId,
  );
}

async function dispatchNamedKey(
  transport: CdpTransport,
  tabId: number,
  key: string,
  code: string,
  windowsVirtualKeyCode: number,
  sessionId?: string,
): Promise<void> {
  await transport.send(
    tabId,
    'Input.dispatchKeyEvent',
    {
      type: 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    },
    sessionId,
  );
  await transport.send(
    tabId,
    'Input.dispatchKeyEvent',
    {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    },
    sessionId,
  );
}

export async function selectNativeOption(
  transport: CdpTransport,
  tabId: number,
  entry: RefEntry,
  requestedValue: string,
): Promise<TypedReceipt> {
  const objectId = await resolveElementObjectId(transport, tabId, entry);
  if (!objectId) {
    return {
      kind: 'staleRef',
      action: 'select',
      tabId,
      message: `Element ref ${entry.ref} could not be resolved.`,
    };
  }

  const probeRes = await transport.send<{
    result?: { value?: ClosedSelectProbe };
  }>(
    tabId,
    'Runtime.callFunctionOn',
    {
      objectId,
      arguments: [{ value: requestedValue }],
      functionDeclaration: CLOSED_SELECT_PROBE_FN,
      returnByValue: true,
    },
    entry.sessionId,
  );

  const probe = probeRes.result?.value;
  if (!probe) {
    return {
      kind: 'selectRefused',
      action: 'select',
      tabId,
      reason: 'unreachable',
      message: 'Failed to inspect <select> element.',
    };
  }

  if (!probe.ok) {
    return {
      kind: 'selectRefused',
      action: 'select',
      tabId,
      reason: probe.error,
      options: probe.options,
      message:
        probe.error === 'option_not_found'
          ? `Option "${requestedValue}" not found. Available options returned in receipt.`
          : `Select refused: ${probe.error}`,
    };
  }

  if (probe.already) {
    return {
      kind: 'finished',
      action: 'select',
      tabId,
      changed: false,
      alreadyApplied: true,
      selected: probe.selectedLabel ?? requestedValue,
      observedValue: probe.value,
    };
  }

  const isMac = process.platform === 'darwin';
  const multiCycle = Boolean(probe.cyclePresses && probe.cyclePresses > 1);
  const canUseDirectTypeahead =
    !probe.sharedPrefix &&
    Boolean(probe.label) &&
    probe.label!.length > 0 &&
    probe.label!.length <= 24 &&
    /^[\x20-\x7e]+$/.test(probe.label!);
  const canUseSingleCycleKey = Boolean(probe.cycleKey && probe.cyclePresses === 1);

  try {
    if (probe.open) {
      await transport
        .send(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration: `function() {
              let open = false;
              try { open = this.matches(':open'); } catch {}
              if (!open) return false;
              this.blur();
              this.focus({ preventScroll: true });
              return true;
            }`,
            returnByValue: true,
          },
          entry.sessionId,
        )
        .catch(() => {});
    }

    if (probe.keyboard && (canUseDirectTypeahead || (!multiCycle && (canUseSingleCycleKey || !isMac)))) {
      await transport.send(
        tabId,
        'DOM.focus',
        { backendNodeId: entry.backendNodeId },
        entry.sessionId,
      );

      if (canUseDirectTypeahead && probe.label) {
        for (const ch of probe.label) {
          await dispatchCharKey(transport, tabId, ch, entry.sessionId);
        }
      } else if (canUseSingleCycleKey && probe.cycleKey) {
        await dispatchCharKey(transport, tabId, probe.cycleKey, entry.sessionId);
      } else if (!isMac && probe.index !== undefined && probe.index >= 0) {
        await dispatchNamedKey(transport, tabId, 'Home', 'Home', 36, entry.sessionId);
        for (let i = 0; i < probe.index; i++) {
          await dispatchNamedKey(
            transport,
            tabId,
            'ArrowDown',
            'ArrowDown',
            40,
            entry.sessionId,
          );
        }
      }
    }

    // Verify whether keyboard navigation landed on the intended option.
    // If keyboard was skipped (multiple/size>1 or multiCycle PostBack guard) or macOS couldn't reach
    // an un-typeable option, apply a clean DOM value assignment + input/change event dispatch.
    const verifyRes = await transport.send<{
      result?: { value?: { value: string; matched: boolean } };
    }>(
      tabId,
      'Runtime.callFunctionOn',
      {
        objectId,
        arguments: [{ value: probe.targetValue ?? '' }],
        functionDeclaration: `function(targetVal) {
          if (this.value === targetVal) {
            return { value: this.value, matched: true };
          }
          const isOptDisabled = (o) => {
            if (!o) return true;
            if (o.disabled || (o.matches && o.matches(':disabled'))) return true;
            const p = o.parentElement;
            return Boolean(p && p.tagName && p.tagName.toLowerCase() === 'optgroup' && p.disabled);
          };
          const option = Array.from(this.options || []).find(
            (o) => o.value === targetVal && !isOptDisabled(o) && !o.hidden,
          );
          const optSetter =
            typeof HTMLOptionElement === 'function'
              ? Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected')?.set
              : undefined;
          if (option && optSetter) {
            if (this.multiple) {
              for (const o of Array.from(this.options || [])) {
                if (o !== option && o.selected) optSetter.call(o, false);
              }
            }
            optSetter.call(option, true);
          } else {
            this.value = targetVal;
          }
          const dispatch =
            typeof EventTarget === 'function' && EventTarget.prototype?.dispatchEvent
              ? (ev) => EventTarget.prototype.dispatchEvent.call(this, ev)
              : (ev) => this.dispatchEvent(ev);
          dispatch(new Event('input', { bubbles: true, composed: true }));
          if (this.isConnected) {
            dispatch(new Event('change', { bubbles: true }));
          }
          return { value: this.value, matched: this.value === targetVal };
        }`,
        returnByValue: true,
      },
      entry.sessionId,
    );

    const finalVal = verifyRes.result?.value?.value;
    return {
      kind: 'finished',
      action: 'select',
      tabId,
      changed: finalVal !== probe.value,
      selected: probe.selectedLabel ?? requestedValue,
      observedValue: finalVal,
    };
  } catch (err) {
    if (isContextDestroyedError(err)) {
      return {
        kind: 'finished',
        action: 'select',
        tabId,
        changed: true,
        selected: probe.selectedLabel ?? requestedValue,
        transition: 'navigation',
        message: 'Selection triggered immediate page navigation/PostBack.',
      };
    }
    throw err;
  }
}
