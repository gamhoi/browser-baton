import type {
  ObservationResult,
  ObserveMode,
  ProgramEndedBy,
  ProgramResult,
  ProgramStep,
  TypedReceipt,
} from '../shared/protocol.js';
import type { BrowserCoreEngine } from './engine.js';

function getOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

export async function runPageProgram(
  engine: BrowserCoreEngine,
  tabId: number,
  steps: ProgramStep[],
  options: { timeoutMs?: number; maxSteps?: number; observe?: ObserveMode } = {},
): Promise<ProgramResult> {
  const maxSteps = Math.min(options.maxSteps ?? 15, 25);
  const timeoutMs = options.timeoutMs ?? 20_000;
  const deadline = Date.now() + timeoutMs;

  if (steps.length > maxSteps) {
    return {
      completedSteps: 0,
      totalSteps: steps.length,
      endedBy: 'stepLimit',
      stepReceipts: [],
      message: `Program exceeded maxSteps (${steps.length} > ${maxSteps}).`,
    };
  }

  const diagWatermark = engine.diagnostics.snapshotWatermark(tabId);
  const needsRef = steps.some(
    (s) =>
      ('ref' in s && Boolean(s.ref)) ||
      ('fromRef' in s && Boolean(s.fromRef)) ||
      ('toRef' in s && Boolean(s.toRef)) ||
      (s.kind === 'wait' && s.condition.kind === 'elementState'),
  );
  let lastObs: ObservationResult | undefined;
  let initialOrigin: string;
  let initialHasSignIn: boolean;
  let initialHasCheckout: boolean;

  if (needsRef && engine.refs.getRefCount(tabId) === 0) {
    const initialObs = await engine.observe(tabId, {
      mode: 'interactive',
      includeScreenshot: false,
    });
    lastObs = initialObs;
    initialOrigin = getOrigin(initialObs.url);
    initialHasSignIn = initialObs.signals.some((s) => s.kind === 'signInPage');
    initialHasCheckout = initialObs.signals.some(
      (s) => s.kind === 'checkoutPage' || s.kind === 'ccNumberInputPresent',
    );
  } else {
    const initialProbe = await engine.probeSignals(tabId);
    initialOrigin = getOrigin(initialProbe.url);
    initialHasSignIn = initialProbe.signals.some((s) => s.kind === 'signInPage');
    initialHasCheckout = initialProbe.signals.some(
      (s) => s.kind === 'checkoutPage' || s.kind === 'ccNumberInputPresent',
    );
  }

  const receipts: TypedReceipt[] = [];
  let obsDirty = false;
  let endedBy: ProgramEndedBy = 'completed';

  for (let i = 0; i < steps.length; i++) {
    if (Date.now() >= deadline) {
      endedBy = 'timedOut';
      break;
    }

    const step = steps[i];
    const navBefore = engine.getNavSeq(tabId);
    let receipt: TypedReceipt;

    switch (step.kind) {
      case 'observe': {
        lastObs = await engine.observe(tabId, {
          includeScreenshot: step.includeScreenshot,
          mode: step.mode ?? 'interactive',
        });
        obsDirty = false;
        receipt = {
          kind: 'finished',
          action: 'observe',
          tabId,
          observation: lastObs,
        };
        break;
      }
      case 'click': {
        receipt = await engine.click(tabId, {
          ref: step.ref,
          x: step.x,
          y: step.y,
          button: step.button,
          clickCount: step.clickCount,
          holdMs: step.holdMs,
          motionProfile: step.motionProfile,
          requireApproval: step.requireApproval,
          approvalPrompt: step.approvalPrompt,
          observeAfter: false,
        });
        break;
      }
      case 'hover': {
        receipt = await engine.hover(tabId, {
          ref: step.ref,
          x: step.x,
          y: step.y,
          motionProfile: step.motionProfile,
          observeAfter: false,
        });
        break;
      }
      case 'drag': {
        receipt = await engine.drag(tabId, {
          fromRef: step.fromRef,
          toRef: step.toRef,
          fromX: step.fromX,
          fromY: step.fromY,
          toX: step.toX,
          toY: step.toY,
          points: step.points,
          button: step.button,
          motionProfile: step.motionProfile,
          observeAfter: false,
        });
        break;
      }
      case 'fill': {
        receipt = await engine.fill(tabId, {
          ref: step.ref,
          x: step.x,
          y: step.y,
          value: step.value,
          clear: step.clear,
          submit: step.submit,
          typingMode: step.typingMode,
          observeAfter: false,
        });
        break;
      }
      case 'select': {
        receipt = await engine.select(tabId, {
          ref: step.ref,
          value: step.value,
          observeAfter: false,
        });
        break;
      }
      case 'press': {
        receipt = await engine.press(tabId, {
          key: step.key,
          ref: step.ref,
          observeAfter: false,
        });
        break;
      }
      case 'scroll': {
        receipt = await engine.scroll(tabId, {
          direction: step.direction,
          pixels: step.pixels,
          edge: step.edge,
          ref: step.ref,
          x: step.x,
          y: step.y,
          observeAfter: false,
        });
        break;
      }
      case 'check': {
        receipt = await engine.check(tabId, {
          ref: step.ref,
          checked: step.checked,
          observeAfter: false,
        });
        break;
      }
      case 'read': {
        receipt = await engine.read(tabId, {
          ref: step.ref,
          kind: step.readKind,
          attribute: step.attribute,
          maxChars: step.maxChars,
        });
        break;
      }
      case 'navigate': {
        receipt = step.url
          ? await engine.navigate(tabId, { kind: 'url', url: step.url }, { observe: 'none' })
          : await engine.navigate(
              tabId,
              { kind: step.history ?? 'reload' },
              { observe: 'none' },
            );
        if (step.url && receipt.kind === 'finished') {
          const nextOrigin = getOrigin(receipt.observedValue || step.url);
          if (nextOrigin) {
            initialOrigin = nextOrigin;
          }
        }
        break;
      }
      case 'wait': {
        receipt = await engine.waitFor(tabId, step.condition, step.timeoutMs);
        break;
      }
    }

    receipts.push(receipt);
    if (step.kind !== 'observe' && step.kind !== 'read') {
      obsDirty = true;
    }

    if (receipt.kind === 'obscuredBy') {
      endedBy = 'obscuredBy';
      break;
    }
    if (receipt.kind === 'selectRefused') {
      endedBy = 'selectRefused';
      break;
    }
    if (receipt.kind === 'staleRef') {
      endedBy = 'staleRef';
      break;
    }
    if (receipt.kind === 'actionRefused') {
      endedBy = 'actionRefused';
      break;
    }
    if (receipt.kind === 'userPaused') {
      endedBy = 'userPaused';
      break;
    }
    if (receipt.kind === 'approvalRequired') {
      endedBy = 'approvalRequired';
      break;
    }
    if (receipt.kind === 'failed') {
      endedBy = 'failed';
      break;
    }

    if (receipt.openedNewTab && i < steps.length - 1) {
      endedBy = 'newTabOpened';
      lastObs = await engine.observe(tabId, { mode: 'interactive', includeScreenshot: false });
      obsDirty = false;
      break;
    }

    const navTriggered =
      receipt.transition === 'navigation' || engine.getNavSeq(tabId) !== navBefore;
    if (navTriggered) {
      const remainingNeedsRef = steps
        .slice(i + 1)
        .some(
          (s) =>
            ('ref' in s && Boolean(s.ref)) ||
            ('fromRef' in s && Boolean(s.fromRef)) ||
            ('toRef' in s && Boolean(s.toRef)) ||
            (s.kind === 'wait' && s.condition.kind === 'elementState'),
        );
      if (remainingNeedsRef) {
        endedBy = 'documentChanged';
        lastObs = await engine.observe(tabId, { mode: 'interactive', includeScreenshot: false });
        obsDirty = false;
        break;
      }
    }

    // Fast signal-only tripwire check after actions (avoids redundant AXTree/DOMSnapshot)
    if (step.kind !== 'observe' && step.kind !== 'read') {
      const probe = await engine.probeSignals(tabId);
      if (probe.signals.some((s) => s.kind === 'nativeDialog')) {
        endedBy = 'nativeDialog';
        lastObs = await engine.observe(tabId, { mode: 'interactive', includeScreenshot: false });
        obsDirty = false;
        break;
      }
      const newOrigin = getOrigin(probe.url);
      if (initialOrigin && newOrigin && newOrigin !== initialOrigin) {
        endedBy = 'siteChanged';
        lastObs = await engine.observe(tabId, { mode: 'interactive', includeScreenshot: false });
        obsDirty = false;
        break;
      }
      const nowSignIn = probe.signals.some((s) => s.kind === 'signInPage');
      if (!initialHasSignIn && nowSignIn) {
        endedBy = 'signIn';
        lastObs = await engine.observe(tabId, { mode: 'interactive', includeScreenshot: false });
        obsDirty = false;
        break;
      }
      const nowCheckout = probe.signals.some(
        (s) => s.kind === 'checkoutPage' || s.kind === 'ccNumberInputPresent',
      );
      if (!initialHasCheckout && nowCheckout) {
        endedBy = 'checkout';
        lastObs = await engine.observe(tabId, { mode: 'interactive', includeScreenshot: false });
        obsDirty = false;
        break;
      }
      if (probe.signals.some((s) => s.kind === 'botCheck')) {
        endedBy = 'botCheck';
        lastObs = await engine.observe(tabId, { mode: 'interactive', includeScreenshot: false });
        obsDirty = false;
        break;
      }
    }
  }

  const lastStepKind = receipts.length > 0 ? steps[receipts.length - 1]?.kind : undefined;
  const effectiveObserve: ObserveMode =
    options.observe ?? (lastStepKind === 'read' || lastStepKind === 'observe' ? 'none' : 'delta');

  if (obsDirty && endedBy === 'completed' && effectiveObserve !== 'none') {
    lastObs = await engine.observeAfterAction(tabId, effectiveObserve);
  }

  const diagnosticAlert = engine.diagnostics.getAlertsSince(tabId, diagWatermark);

  return {
    completedSteps: receipts.length,
    totalSteps: steps.length,
    endedBy,
    stepReceipts: receipts,
    ...(lastObs ? { finalObservation: lastObs } : {}),
    ...(diagnosticAlert ? { diagnosticAlert } : {}),
  };
}
