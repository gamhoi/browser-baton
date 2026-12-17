import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BrowserCoreEngine } from '../core/engine.js';
import type { ObservationResult, ProgramStep } from '../shared/protocol.js';
import { SERVER_VERSION } from '../shared/version.js';
import type { ExtensionBridgeServer } from './bridge-server.js';

function formatObservationText(obs: ObservationResult): string {
  const signalText =
    obs.signals.length > 0
      ? `Signals: ${obs.signals.map((s) => s.kind).join(', ')}\n`
      : '';
  return [
    `Tab ${obs.tabId} | ${obs.title || '(untitled)'}`,
    `URL: ${obs.url}`,
    `Viewport: ${obs.viewport.pixelWidth}x${obs.viewport.pixelHeight} (scrollY=${obs.viewport.scrollY}/${obs.viewport.scrollMaxY}, dpr=${obs.viewport.deviceScaleFactor})`,
    `${signalText}Refs: ${obs.refCount} (snapshot gen=${obs.generation})`,
    '--- Accessibility Tree ---',
    obs.treeText || '(empty accessibility tree)',
  ].join('\n');
}

function buildObservationContent(obs: ObservationResult) {
  const content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  > = [{ type: 'text', text: formatObservationText(obs) }];

  if (obs.screenshotBase64 && obs.screenshotMimeType) {
    content.push({
      type: 'image',
      data: obs.screenshotBase64,
      mimeType: obs.screenshotMimeType,
    });
  }
  return content;
}

export function createBrowserMcpServer(
  engine: BrowserCoreEngine,
  bridge: ExtensionBridgeServer,
): McpServer {
  const serverStartedAt = new Date().toISOString();
  const server = new McpServer({
    name: 'browser-baton',
    version: SERVER_VERSION,
  });

  server.tool(
    'browser_status',
    'Check connection status between the local MCP server and the Chrome MV3 extension bridge.',
    {},
    async () => {
      const connected = bridge.isConnected();
      const tabs = connected ? await engine.listTabs().catch(() => []) : [];
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                connected,
                bridgePort: bridge.getPort(),
                extensionVersion: bridge.getExtensionVersion(),
                serverVersion: SERVER_VERSION,
                serverPid: process.pid,
                serverStartedAt,
                attachedTabCount: tabs.filter((t) => t.attached).length,
                totalTabCount: tabs.length,
                pausedTabIds: engine.getPausedTabIds(),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'browser_tabs',
    'List, create, activate, close, or detach Chrome tabs.',
    {
      action: z.enum(['list', 'create', 'activate', 'close', 'detach']),
      tabId: z.number().int().optional(),
      url: z.string().optional(),
      active: z.boolean().optional(),
    },
    async ({ action, tabId, url, active }) => {
      if (action === 'list') {
        const tabs = await engine.listTabs();
        return { content: [{ type: 'text', text: JSON.stringify(tabs, null, 2) }] };
      }
      if (action === 'create') {
        const tab = await engine.createTab(url, active ?? true);
        return { content: [{ type: 'text', text: JSON.stringify(tab, null, 2) }] };
      }
      const targetId = await engine.resolveTargetTabId(tabId);
      if (action === 'activate') await engine.activateTab(targetId);
      else if (action === 'close') await engine.closeTab(targetId);
      else if (action === 'detach') await engine.detachTab(targetId);
      return {
        content: [
          { type: 'text', text: JSON.stringify({ ok: true, action, tabId: targetId }) },
        ],
      };
    },
  );

  server.tool(
    'browser_navigate',
    'Navigate a tab to an http/https URL, or go back, forward, or reload.',
    {
      tabId: z.number().int().optional(),
      url: z.string().optional(),
      history: z.enum(['back', 'forward', 'reload']).optional(),
    },
    async ({ tabId, url, history }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = url
        ? await engine.navigate(targetId, { kind: 'url', url })
        : await engine.navigate(targetId, { kind: history ?? 'reload' });

      if (receipt.observation) {
        const { observation, ...meta } = receipt;
        return {
          content: [
            { type: 'text', text: JSON.stringify(meta, null, 2) },
            ...buildObservationContent(observation),
          ],
        };
      }
      return { content: [{ type: 'text', text: JSON.stringify(receipt, null, 2) }] };
    },
  );

  server.tool(
    'browser_observe',
    'Observe the current page via compact Accessibility Tree + ElementRefs (e1, e2...), viewport info, security signals, and optional screenshot. Supports pagination via maxLines/offsetLines.',
    {
      tabId: z.number().int().optional(),
      includeScreenshot: z.boolean().optional(),
      fullPage: z.boolean().optional(),
      maxLines: z.number().int().positive().optional(),
      offsetLines: z.number().int().min(0).optional(),
    },
    async ({ tabId, includeScreenshot, fullPage, maxLines, offsetLines }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const obs = await engine.observe(targetId, {
        includeScreenshot,
        fullPage,
        maxLines,
        offsetLines,
      });
      return { content: buildObservationContent(obs) };
    },
  );

  server.tool(
    'browser_click',
    'Click an element by ElementRef (with scroll-into-view and occlusion detection) or by viewport (x, y) coordinates. Optionally prompts the user for in-page approval before clicking.',
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clickCount: z.number().int().min(1).max(3).optional(),
      motionProfile: z.enum(['natural', 'subtle', 'instant']).optional(),
      observeAfter: z.boolean().optional(),
      requireApproval: z.boolean().optional(),
      approvalPrompt: z.string().optional(),
    },
    async ({
      tabId,
      ref,
      x,
      y,
      button,
      clickCount,
      motionProfile,
      observeAfter,
      requireApproval,
      approvalPrompt,
    }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = await engine.click(targetId, {
        ref,
        x,
        y,
        button,
        clickCount,
        motionProfile,
        observeAfter: observeAfter ?? true,
        requireApproval,
        approvalPrompt,
      });
      const { observation, ...meta } = receipt;
      const content = [{ type: 'text' as const, text: JSON.stringify(meta, null, 2) }];
      if (observation) {
        return { content: [...content, ...buildObservationContent(observation)] };
      }
      return { content };
    },
  );

  server.tool(
    'browser_fill',
    'Focus and type text into an input/textarea/contenteditable element identified by ElementRef.',
    {
      tabId: z.number().int().optional(),
      ref: z.string(),
      value: z.string(),
      clear: z.boolean().optional(),
      submit: z.boolean().optional(),
      typingMode: z.enum(['human', 'fast', 'instant']).optional(),
      observeAfter: z.boolean().optional(),
    },
    async ({ tabId, ref, value, clear, submit, typingMode, observeAfter }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = await engine.fill(targetId, {
        ref,
        value,
        clear,
        submit,
        typingMode,
        observeAfter: observeAfter ?? true,
      });
      const { observation, ...meta } = receipt;
      const content = [{ type: 'text' as const, text: JSON.stringify(meta, null, 2) }];
      if (observation) {
        return { content: [...content, ...buildObservationContent(observation)] };
      }
      return { content };
    },
  );

  server.tool(
    'browser_select',
    'Select an option in a native <select> element without opening OS popup menus (uses closed_select probe + keyboard/DOM selection, returning valid options on mismatch).',
    {
      tabId: z.number().int().optional(),
      ref: z.string(),
      value: z.string(),
      observeAfter: z.boolean().optional(),
    },
    async ({ tabId, ref, value, observeAfter }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = await engine.select(targetId, {
        ref,
        value,
        observeAfter: observeAfter ?? true,
      });
      const { observation, ...meta } = receipt;
      const content = [{ type: 'text' as const, text: JSON.stringify(meta, null, 2) }];
      if (observation) {
        return { content: [...content, ...buildObservationContent(observation)] };
      }
      return { content };
    },
  );

  server.tool(
    'browser_press',
    'Press a key or key chord (e.g. "Enter", "Escape", "Tab", "Meta+a", "Control+c"), optionally focusing a ref first.',
    {
      tabId: z.number().int().optional(),
      key: z.string(),
      ref: z.string().optional(),
      observeAfter: z.boolean().optional(),
    },
    async ({ tabId, key, ref, observeAfter }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = await engine.press(targetId, {
        key,
        ref,
        observeAfter: observeAfter ?? false,
      });
      const { observation, ...meta } = receipt;
      const content = [{ type: 'text' as const, text: JSON.stringify(meta, null, 2) }];
      if (observation) {
        return { content: [...content, ...buildObservationContent(observation)] };
      }
      return { content };
    },
  );

  server.tool(
    'browser_scroll',
    'Scroll the page in a direction or scroll a specific ElementRef into view.',
    {
      tabId: z.number().int().optional(),
      direction: z.enum(['up', 'down', 'left', 'right']).optional(),
      pixels: z.number().int().positive().optional(),
      ref: z.string().optional(),
      observeAfter: z.boolean().optional(),
    },
    async ({ tabId, direction, pixels, ref, observeAfter }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = await engine.scroll(targetId, {
        direction,
        pixels,
        ref,
        observeAfter: observeAfter ?? true,
      });
      const { observation, ...meta } = receipt;
      const content = [{ type: 'text' as const, text: JSON.stringify(meta, null, 2) }];
      if (observation) {
        return { content: [...content, ...buildObservationContent(observation)] };
      }
      return { content };
    },
  );

  server.tool(
    'browser_wait',
    'Wait for a fixed delay, text appearance/disappearance, element state, DOM stability, or network idle.',
    {
      tabId: z.number().int().optional(),
      kind: z.enum([
        'delay',
        'textPresent',
        'textAbsent',
        'elementState',
        'domStable',
        'networkIdle',
      ]),
      durationMs: z.number().int().positive().optional(),
      quietMs: z.number().int().positive().optional(),
      text: z.string().optional(),
      ref: z.string().optional(),
      state: z.enum(['visible', 'hidden', 'enabled', 'valueEquals']).optional(),
      expectedValue: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
    },
    async ({
      tabId,
      kind,
      durationMs,
      quietMs,
      text,
      ref,
      state,
      expectedValue,
      timeoutMs,
    }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      let receipt;
      if (kind === 'delay') {
        receipt = await engine.waitFor(
          targetId,
          { kind: 'delay', durationMs: durationMs ?? 1000 },
          timeoutMs,
        );
      } else if (kind === 'domStable') {
        receipt = await engine.waitFor(
          targetId,
          { kind: 'domStable', quietMs },
          timeoutMs,
        );
      } else if (kind === 'networkIdle') {
        receipt = await engine.waitFor(targetId, { kind: 'networkIdle' }, timeoutMs);
      } else if (kind === 'textPresent' || kind === 'textAbsent') {
        receipt = await engine.waitFor(
          targetId,
          { kind, text: text ?? '' },
          timeoutMs,
        );
      } else {
        receipt = await engine.waitFor(
          targetId,
          {
            kind: 'elementState',
            ref: ref ?? '',
            state: state ?? 'visible',
            expectedValue,
          },
          timeoutMs,
        );
      }
      return { content: [{ type: 'text', text: JSON.stringify(receipt, null, 2) }] };
    },
  );

  server.tool(
    'browser_wait_for_resume',
    'Wait until the user finishes manual control (clicks "Give Control Back" or switches tabs) and return a fresh observation. Use requireUserAction=true when asking the user to solve a CAPTCHA, log in, or review before continuing.',
    {
      tabId: z.number().int().optional(),
      prompt: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
      requireUserAction: z.boolean().optional(),
      includeScreenshot: z.boolean().optional(),
    },
    async ({ tabId, prompt, timeoutMs, requireUserAction, includeScreenshot }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = await engine.waitForUserResume(targetId, {
        prompt,
        timeoutMs,
        requireUserAction,
        includeScreenshot,
      });
      const { observation, ...meta } = receipt;
      const content = [{ type: 'text' as const, text: JSON.stringify(meta, null, 2) }];
      if (observation) {
        return { content: [...content, ...buildObservationContent(observation)] };
      }
      return { content };
    },
  );

  server.tool(
    'browser_capture',
    'Capture a PNG screenshot of the viewport, full page, or a specific ElementRef (automatically redacting visible password inputs).',
    {
      tabId: z.number().int().optional(),
      fullPage: z.boolean().optional(),
      ref: z.string().optional(),
      redactPasswords: z.boolean().optional(),
    },
    async ({ tabId, fullPage, ref, redactPasswords }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const shot = await engine.capture(targetId, {
        fullPage,
        ref,
        redactPasswords: redactPasswords ?? true,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              tabId: targetId,
              redactionsPresent: shot.redactionsPresent,
            }),
          },
          {
            type: 'image',
            data: shot.base64,
            mimeType: shot.mimeType,
          },
        ],
      };
    },
  );

  server.tool(
    'browser_upload',
    'Set local file path(s) on an <input type="file"> ElementRef (or wrapper containing one) via CDP DOM.setFileInputFiles.',
    {
      tabId: z.number().int().optional(),
      ref: z.string(),
      files: z.array(z.string()).min(1),
      observeAfter: z.boolean().optional(),
    },
    async ({ tabId, ref, files, observeAfter }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = await engine.uploadFiles(targetId, {
        ref,
        files,
        observeAfter: observeAfter ?? true,
      });
      const { observation, ...meta } = receipt;
      const content = [{ type: 'text' as const, text: JSON.stringify(meta, null, 2) }];
      if (observation) {
        return { content: [...content, ...buildObservationContent(observation)] };
      }
      return { content };
    },
  );

  const ProgramStepSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('observe'), includeScreenshot: z.boolean().optional() }),
    z.object({
      kind: z.literal('click'),
      ref: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clickCount: z.number().int().optional(),
      motionProfile: z.enum(['natural', 'subtle', 'instant']).optional(),
    }),
    z.object({
      kind: z.literal('fill'),
      ref: z.string(),
      value: z.string(),
      clear: z.boolean().optional(),
      submit: z.boolean().optional(),
      typingMode: z.enum(['human', 'fast', 'instant']).optional(),
    }),
    z.object({ kind: z.literal('select'), ref: z.string(), value: z.string() }),
    z.object({ kind: z.literal('press'), key: z.string(), ref: z.string().optional() }),
    z.object({
      kind: z.literal('scroll'),
      direction: z.enum(['up', 'down', 'left', 'right']).optional(),
      pixels: z.number().optional(),
      ref: z.string().optional(),
    }),
    z.object({
      kind: z.literal('wait'),
      condition: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('delay'), durationMs: z.number().int().positive() }),
        z.object({ kind: z.literal('textPresent'), text: z.string() }),
        z.object({ kind: z.literal('textAbsent'), text: z.string() }),
        z.object({ kind: z.literal('domStable'), quietMs: z.number().int().positive().optional() }),
        z.object({ kind: z.literal('networkIdle') }),
        z.object({
          kind: z.literal('elementState'),
          ref: z.string(),
          state: z.enum(['visible', 'hidden', 'enabled', 'valueEquals']),
          expectedValue: z.string().optional(),
        }),
      ]),
      timeoutMs: z.number().int().positive().optional(),
    }),
  ]);

  server.tool(
    'browser_run_program',
    'Execute a bounded sequence of deterministic page actions in one round-trip, aborting immediately on safety tripwires (siteChanged, obscuredBy, selectRefused, signIn, checkout, userPaused).',
    {
      tabId: z.number().int().optional(),
      steps: z.array(ProgramStepSchema).min(1).max(25),
      timeoutMs: z.number().int().positive().optional(),
      maxSteps: z.number().int().positive().optional(),
    },
    async ({ tabId, steps, timeoutMs, maxSteps }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const result = await engine.runProgram(targetId, steps as ProgramStep[], {
        timeoutMs,
        maxSteps,
      });
      const { finalObservation, ...summary } = result;
      const content = [{ type: 'text' as const, text: JSON.stringify(summary, null, 2) }];
      if (finalObservation) {
        return { content: [...content, ...buildObservationContent(finalObservation)] };
      }
      return { content };
    },
  );

  return server;
}
