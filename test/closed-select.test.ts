import assert from 'node:assert/strict';
import test from 'node:test';
import type { CdpTransport } from '../src/core/cdp.js';
import { selectNativeOption } from '../src/core/closed-select.js';
import type { RefEntry } from '../src/shared/protocol.js';

const baseEntry: RefEntry = {
  ref: 'e3',
  tabId: 1,
  frameId: 'main',
  backendNodeId: 303,
  role: 'combobox',
  name: 'Country',
  tagName: 'select',
  generation: 1,
};

test('selectNativeOption returns option_not_found with full options list', async () => {
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method) {
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj-1' } } as never;
      }
      if (method === 'Runtime.callFunctionOn') {
        return {
          result: {
            value: {
              ok: false,
              error: 'option_not_found',
              options: ['United States', 'Canada', 'Japan'],
            },
          },
        } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const receipt = await selectNativeOption(transport, 1, baseEntry, 'Germany');
  assert.equal(receipt.kind, 'selectRefused');
  assert.equal(receipt.reason, 'option_not_found');
  assert.deepEqual(receipt.options, ['United States', 'Canada', 'Japan']);
});

test('selectNativeOption drives closed select via cycle_key/typeahead and confirms change', async () => {
  const keyEvents: Array<Record<string, unknown>> = [];
  let callCount = 0;

  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method, params) {
      if (method === 'DOM.resolveNode') {
        return { object: { objectId: 'obj-1' } } as never;
      }
      if (method === 'DOM.focus') {
        return {} as never;
      }
      if (method === 'Input.dispatchKeyEvent') {
        keyEvents.push(params ?? {});
        return {} as never;
      }
      if (method === 'Runtime.callFunctionOn') {
        callCount += 1;
        if (callCount === 1) {
          return {
            result: {
              value: {
                ok: true,
                keyboard: true,
                sharedPrefix: true,
                cycleKey: 'c',
                cyclePresses: 1,
                index: 1,
                label: 'Canada',
                targetValue: 'CA',
                selectedLabel: 'Canada',
                value: 'US',
                focused: false,
                open: false,
              },
            },
          } as never;
        }
        return {
          result: { value: { value: 'CA', matched: true } },
        } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const receipt = await selectNativeOption(transport, 1, baseEntry, 'Canada');
  assert.equal(receipt.kind, 'finished');
  assert.equal(receipt.changed, true);
  assert.equal(receipt.observedValue, 'CA');
  assert.equal(receipt.selected, 'Canada');
  // 1 cycle press * (keyDown + keyUp) = 2 events
  assert.equal(keyEvents.length, 2);
  assert.equal(keyEvents[0].key, 'c');
});

test('selectNativeOption short-circuits when option is already selected', async () => {
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } } as never;
      if (method === 'Runtime.callFunctionOn') {
        return {
          result: {
            value: {
              ok: true,
              already: true,
              value: 'JP',
              selectedLabel: 'Japan',
            },
          },
        } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const receipt = await selectNativeOption(transport, 1, baseEntry, 'Japan');
  assert.equal(receipt.kind, 'finished');
  assert.equal(receipt.alreadyApplied, true);
  assert.equal(receipt.changed, false);
  assert.equal(receipt.observedValue, 'JP');
});

test('selectNativeOption skips multi-keystroke cycling when cyclePresses > 1 and assigns value atomically', async () => {
  const keyEvents: Array<Record<string, unknown>> = [];
  let callCount = 0;

  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method, params) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } } as never;
      if (method === 'Input.dispatchKeyEvent') {
        keyEvents.push(params ?? {});
        return {} as never;
      }
      if (method === 'Runtime.callFunctionOn') {
        callCount += 1;
        if (callCount === 1) {
          return {
            result: {
              value: {
                ok: true,
                keyboard: true,
                sharedPrefix: true,
                cycleKey: 'c',
                cyclePresses: 3,
                index: 3,
                label: 'China',
                targetValue: 'CN',
                selectedLabel: 'China',
                value: 'US',
                focused: false,
                open: false,
              },
            },
          } as never;
        }
        return {
          result: { value: { value: 'CN', matched: true } },
        } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const receipt = await selectNativeOption(transport, 1, baseEntry, 'China');
  assert.equal(receipt.kind, 'finished');
  assert.equal(receipt.changed, true);
  assert.equal(receipt.observedValue, 'CN');
  assert.equal(keyEvents.length, 0);
});

test('selectNativeOption treats Execution context destroyed during verify as navigation transition', async () => {
  let callCount = 0;
  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } } as never;
      if (method === 'DOM.focus' || method === 'Input.dispatchKeyEvent') return {} as never;
      if (method === 'Runtime.callFunctionOn') {
        callCount += 1;
        if (callCount === 1) {
          return {
            result: {
              value: {
                ok: true,
                keyboard: true,
                sharedPrefix: false,
                label: 'SHANGHAI',
                targetValue: 'SHG',
                selectedLabel: 'CHINA, SHANGHAI',
                value: '',
                focused: false,
                open: false,
              },
            },
          } as never;
        }
        throw new Error('Execution context was destroyed.');
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const receipt = await selectNativeOption(transport, 1, baseEntry, 'SHANGHAI');
  assert.equal(receipt.kind, 'finished');
  assert.equal(receipt.changed, true);
  assert.equal(receipt.transition, 'navigation');
});

test('selectNativeOption closes an already open <select> via blur/focus before selecting', async () => {
  const fnCalls: string[] = [];
  let callCount = 0;

  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method, params) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } } as never;
      if (method === 'DOM.focus' || method === 'Input.dispatchKeyEvent') return {} as never;
      if (method === 'Runtime.callFunctionOn') {
        callCount += 1;
        const decl = String(params?.functionDeclaration ?? '');
        fnCalls.push(decl);
        if (callCount === 1) {
          return {
            result: {
              value: {
                ok: true,
                keyboard: true,
                sharedPrefix: false,
                label: 'Canada',
                targetValue: 'CA',
                selectedLabel: 'Canada',
                value: 'US',
                focused: true,
                open: true,
              },
            },
          } as never;
        }
        if (callCount === 2) {
          return { result: { value: true } } as never;
        }
        return { result: { value: { value: 'CA', matched: true } } } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const receipt = await selectNativeOption(transport, 1, baseEntry, 'Canada');
  assert.equal(receipt.kind, 'finished');
  assert.equal(receipt.observedValue, 'CA');
  assert.ok(fnCalls.some((fn) => fn.includes('this.blur()')));
});

test('selectNativeOption probe checks optgroup disabled and fallback dispatches composed input event', async () => {
  const fnCalls: string[] = [];
  let callCount = 0;

  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method, params) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } } as never;
      if (method === 'DOM.focus' || method === 'Input.dispatchKeyEvent') return {} as never;
      if (method === 'Runtime.callFunctionOn') {
        callCount += 1;
        const decl = String(params?.functionDeclaration ?? '');
        fnCalls.push(decl);
        if (callCount === 1) {
          return {
            result: {
              value: {
                ok: true,
                keyboard: false,
                targetValue: 'OPT2',
                selectedLabel: 'Option 2',
                value: 'OPT1',
                focused: false,
                open: false,
              },
            },
          } as never;
        }
        return { result: { value: { value: 'OPT2', matched: true } } } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const receipt = await selectNativeOption(transport, 1, baseEntry, 'Option 2');
  assert.equal(receipt.kind, 'finished');
  assert.equal(receipt.observedValue, 'OPT2');
  assert.ok(fnCalls[0]?.includes("parent.tagName.toLowerCase() === 'optgroup'"));
  assert.ok(fnCalls[1]?.includes('HTMLOptionElement.prototype'));
  assert.ok(fnCalls[1]?.includes('composed: true'));
});

test('selectNativeOption uses tagName check, allows direct typeahead despite cyclePresses > 1, and skips disabled optgroup in fallback', async () => {
  const keyTexts: string[] = [];
  const fnCalls: string[] = [];
  let callCount = 0;

  const transport: CdpTransport = {
    isConnected: () => true,
    onEvent: () => () => {},
    async hostCall() {
      return {};
    },
    async send(_tabId, method, params) {
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } } as never;
      if (method === 'DOM.focus') return {} as never;
      if (method === 'Input.dispatchKeyEvent') {
        if (params?.type === 'keyDown' && typeof params.text === 'string') {
          keyTexts.push(params.text);
        }
        return {} as never;
      }
      if (method === 'Runtime.callFunctionOn') {
        callCount += 1;
        const decl = String(params?.functionDeclaration ?? '');
        fnCalls.push(decl);
        if (callCount === 1) {
          return {
            result: {
              value: {
                ok: true,
                keyboard: true,
                sharedPrefix: false,
                cycleKey: 'a',
                cyclePresses: 3,
                label: 'Apricot',
                targetValue: 'APR',
                selectedLabel: 'Apricot',
                value: 'ALP',
                focused: true,
                open: false,
              },
            },
          } as never;
        }
        return { result: { value: { value: 'APR', matched: true } } } as never;
      }
      throw new Error(`Unexpected ${method}`);
    },
  };

  const receipt = await selectNativeOption(transport, 1, baseEntry, 'Apricot');
  assert.equal(receipt.kind, 'finished');
  assert.ok(fnCalls[0]?.includes("String(this.tagName || '').toLowerCase() !== 'select'"));
  assert.equal(keyTexts.join(''), 'Apricot');
  assert.ok(fnCalls[1]?.includes("p.tagName.toLowerCase() === 'optgroup' && p.disabled"));
  assert.ok(fnCalls[1]?.includes('EventTarget.prototype.dispatchEvent'));
});
