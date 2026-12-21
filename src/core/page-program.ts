import type {
  ObservationResult,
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
  options: { timeoutMs?: number; maxSteps?: number } = {},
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

  const initialObs = await engine.observe(tabId, { includeScreenshot: false });
  const initialOrigin = getOrigin(initialObs.url);
  const initialHasSignIn = initialObs.signals.some((s) => s.kind === 'signInPage');
  const initialHasCheckout = initialObs.signals.some(
    (s) => s.kind === 'checkoutPage' || s.kind === 'ccNumberInputPresent',
  );

  const receipts: TypedReceipt[] = [];
  let lastObs: ObservationResult = initialObs;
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
          ? await engine.navigate(tabId, { kind: 'url', url: step.url })
          : await engine.navigate(tabId, { kind: step.history ?? 'reload' });
        break;
      }
      case 'wait': {
        receipt = await engine.waitFor(tabId, step.condition, step.timeoutMs);
        break;
      }
    }

    receipts.push(receipt);
    if (step.kind !== 'observe') {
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
      lastObs = await engine.observe(tabId, { includeScreenshot: false });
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
            (s.kind === 'wait' && s.condition.kind === 'elementState'),
        );
      if (remainingNeedsRef) {
        endedBy = 'documentChanged';
        lastObs = await engine.observe(tabId, { includeScreenshot: false });
        obsDirty = false;
        break;
      }
    }

    // Tripwire check on mutating actions
    if (
      step.kind === 'click' ||
      step.kind === 'fill' ||
      step.kind === 'press' ||
      step.kind === 'check'
    ) {
      const checkObs = await engine.observe(tabId, { includeScreenshot: false });
      lastObs = checkObs;
      obsDirty = false;

      const newOrigin = getOrigin(checkObs.url);
      if (initialOrigin && newOrigin && newOrigin !== initialOrigin) {
        endedBy = 'siteChanged';
        break;
      }
      const nowSignIn = checkObs.signals.some((s) => s.kind === 'signInPage');
      if (!initialHasSignIn && nowSignIn) {
        endedBy = 'signIn';
        break;
      }
      const nowCheckout = checkObs.signals.some(
        (s) => s.kind === 'checkoutPage' || s.kind === 'ccNumberInputPresent',
      );
      if (!initialHasCheckout && nowCheckout) {
        endedBy = 'checkout';
        break;
      }
      if (checkObs.signals.some((s) => s.kind === 'botCheck')) {
        endedBy = 'botCheck';
        break;
      }
    }
  }

  if (obsDirty && endedBy === 'completed') {
    lastObs = await engine.observe(tabId, { includeScreenshot: false });
  }

  return {
    completedSteps: receipts.length,
    totalSteps: steps.length,
    endedBy,
    stepReceipts: receipts,
    finalObservation: lastObs,
  };
}
