import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BrowserCoreEngine } from '../core/engine.js';
import type {
  DiagnosticAlert,
  ObservationResult,
  ObserveMode,
  ProgramStep,
  TypedReceipt,
  WaitCondition,
} from '../shared/protocol.js';
import { SERVER_VERSION } from '../shared/version.js';
import type { ExtensionBridgeServer } from './bridge-server.js';

const SERVER_INSTRUCTIONS = [
  'Browser Baton controls the user\'s real Chrome with instant human takeover.',
  'Batch predictable steps in browser_act (steps:[...]). Actions return compact semantic deltas automatically; call browser_observe(query=...) or mode="full" only when needed.',
  'Check ⚠ diagnostic hints with browser_console or browser_network.',
].join('\n');

function formatObservationText(obs: ObservationResult): string {
  const signalText =
    obs.signals.length > 0
      ? ` | Signals: ${obs.signals.map((s) => s.kind).join(', ')}`
      : '';

  if (obs.mode === 'delta') {
    const ds = obs.deltaSummary;
    const extras: string[] = [];
    if (ds?.urlChanged) extras.push(obs.url);
    if (ds?.viewportChanged) extras.push(`scrollY=${obs.viewport.scrollY}/${obs.viewport.scrollMaxY}`);
    const extraText = extras.length > 0 ? ` | ${extras.join(' | ')}` : '';
    if (ds?.unchanged) {
      return `Delta (gen=${obs.generation}, unchanged)${extraText}${signalText}`;
    }
    const summary = ds
      ? `+${ds.added} ~${ds.changed} -${ds.removed}`
      : 'changed';
    return `Delta (gen=${obs.generation}, ${summary})${extraText}${signalText}\n${obs.treeText}`;
  }

  const header = `Tab ${obs.tabId} | ${obs.title || '(untitled)'} | ${obs.url}\nViewport ${obs.viewport.pixelWidth}x${obs.viewport.pixelHeight} scrollY=${obs.viewport.scrollY}/${obs.viewport.scrollMaxY} dpr=${obs.viewport.deviceScaleFactor} | gen=${obs.generation} refs=${obs.refCount}${signalText}`;
  return `${header}\n${obs.treeText || '(empty)'}`;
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

function formatAlertLine(alert?: DiagnosticAlert): string {
  return alert ? `\n⚠ ${alert.summary}` : '';
}

function formatReceiptLine(r: TypedReceipt): string {
  if (r.kind === 'finished') {
    const bits: string[] = [`✓ ${r.action}`];
    if (r.action === 'read' && r.observedValue !== undefined) {
      bits.push(r.observedValue);
    } else if (r.observedValue !== undefined && r.observedValue !== '') {
      bits.push(`-> ${r.observedValue}`);
    } else if (r.selected !== undefined) {
      bits.push(`selected=${r.selected}`);
    }
    if (r.alreadyApplied || (r.action === 'scroll' && r.changed === false)) {
      bits.push('(unchanged)');
    }
    if (r.openedNewTab) bits.push('[newTab]');
    if (r.transition === 'navigation') bits.push('[nav]');
    if (r.truncated) bits.push('[truncated]');
    if (r.userActionRequired) bits.push('[userActionRequired]');
    if (r.reason && (r.userActionRequired || r.reason === 'no_effect')) {
      bits.push(`reason=${r.reason}`);
    }
    if (r.message && (r.userActionRequired || r.reason === 'no_effect')) {
      bits.push(`| ${r.message}`);
    }
    return bits.join(' ');
  }
  const extra: string[] = [];
  if (r.reason) extra.push(`reason=${r.reason}`);
  if (r.obscuredBy) {
    extra.push(
      `obscuredBy=${r.obscuredBy.tag}${r.obscuredBy.id ? `#${r.obscuredBy.id}` : ''}${r.obscuredBy.role ? `[${r.obscuredBy.role}]` : ''}`,
    );
  }
  if (r.options && r.options.length > 0) {
    extra.push(`options=${JSON.stringify(r.options.slice(0, 12))}`);
  }
  if (r.userActionRequired) extra.push('userActionRequired=true');
  if (r.message) extra.push(r.message);
  return `✗ ${r.action} (${r.kind})${extra.length ? ` ${extra.join(' | ')}` : ''}`;
}

const PointSchema = z.object({ x: z.number(), y: z.number() });

const FlatStepSchema = z.object({
  op: z.enum([
    'click',
    'fill',
    'select',
    'check',
    'press',
    'hover',
    'drag',
    'scroll',
    'wait',
    'read',
    'navigate',
  ]),
  ref: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  value: z.string().optional(),
  key: z.string().optional(),
  checked: z.boolean().optional(),
  clear: z.boolean().optional(),
  submit: z.boolean().optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  clickCount: z.number().int().min(1).max(3).optional(),
  holdMs: z.number().int().min(0).max(15000).optional(),
  fromRef: z.string().optional(),
  toRef: z.string().optional(),
  points: z.array(PointSchema).min(2).optional(),
  direction: z.enum(['up', 'down', 'left', 'right']).optional(),
  edge: z.enum(['top', 'bottom']).optional(),
  pixels: z.number().int().positive().optional(),
  url: z.string().optional(),
  history: z.enum(['back', 'forward', 'reload']).optional(),
  readKind: z.enum(['text', 'html', 'value', 'checked', 'attribute']).optional(),
  attribute: z.string().optional(),
  maxChars: z.number().int().positive().optional(),
  waitFor: z
    .enum([
      'delay',
      'textPresent',
      'textAbsent',
      'domStable',
      'networkIdle',
      'visible',
      'hidden',
      'enabled',
      'valueEquals',
    ])
    .optional(),
  text: z.string().optional(),
  ms: z.number().int().positive().optional(),
  requireApproval: z.boolean().optional(),
  approvalPrompt: z.string().optional(),
});

type FlatStepInput = z.infer<typeof FlatStepSchema>;

function toProgramStep(s: FlatStepInput): ProgramStep {
  switch (s.op) {
    case 'click':
      return {
        kind: 'click',
        ref: s.ref,
        x: s.x,
        y: s.y,
        button: s.button,
        clickCount: s.clickCount,
        holdMs: s.holdMs,
        requireApproval: s.requireApproval,
        approvalPrompt: s.approvalPrompt,
      };
    case 'hover':
      return { kind: 'hover', ref: s.ref, x: s.x, y: s.y };
    case 'drag':
      return {
        kind: 'drag',
        fromRef: s.fromRef,
        toRef: s.toRef,
        points: s.points,
        button: s.button,
      };
    case 'fill':
      return {
        kind: 'fill',
        ref: s.ref,
        x: s.x,
        y: s.y,
        value: s.value ?? '',
        clear: s.clear,
        submit: s.submit,
      };
    case 'select':
      return { kind: 'select', ref: s.ref ?? '', value: s.value ?? '' };
    case 'check':
      return { kind: 'check', ref: s.ref ?? '', checked: s.checked ?? true };
    case 'press':
      return { kind: 'press', key: s.key ?? '', ref: s.ref };
    case 'scroll':
      return {
        kind: 'scroll',
        direction: s.direction,
        pixels: s.pixels,
        edge: s.edge,
        ref: s.ref,
        x: s.x,
        y: s.y,
      };
    case 'read':
      return {
        kind: 'read',
        ref: s.ref,
        readKind: s.readKind,
        attribute: s.attribute,
        maxChars: s.maxChars,
      };
    case 'navigate':
      return { kind: 'navigate', url: s.url, history: s.history };
    case 'wait': {
      const wf = s.waitFor ?? 'delay';
      let condition: WaitCondition;
      if (wf === 'delay') {
        condition = { kind: 'delay', durationMs: s.ms ?? 1000 };
      } else if (wf === 'domStable') {
        condition = { kind: 'domStable' };
      } else if (wf === 'networkIdle') {
        condition = { kind: 'networkIdle' };
      } else if (wf === 'textPresent' || wf === 'textAbsent') {
        condition = { kind: wf, text: s.text ?? '' };
      } else {
        condition = {
          kind: 'elementState',
          ref: s.ref ?? '',
          state: wf,
          expectedValue: s.value,
        };
      }
      return { kind: 'wait', condition, timeoutMs: s.ms };
    }
  }
}

export function createBrowserMcpServer(
  engine: BrowserCoreEngine,
  bridge: ExtensionBridgeServer,
): McpServer {
  const serverStartedAt = new Date().toISOString();
  const server = new McpServer(
    { name: 'browser-baton', version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  // 1. browser_tabs (includes status)
  server.tool(
    'browser_tabs',
    'Manage tabs or inspect bridge status.',
    {
      action: z.enum(['status', 'list', 'create', 'activate', 'close', 'detach']),
      tabId: z.number().int().optional(),
      url: z.string().optional(),
      active: z.boolean().optional(),
    },
    async ({ action, tabId, url, active }) => {
      if (action === 'status') {
        const connected = bridge.isConnected();
        const tabs = connected ? await engine.listTabs().catch(() => []) : [];
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                connected,
                port: bridge.getPort(),
                extVersion: bridge.getExtensionVersion(),
                serverVersion: SERVER_VERSION,
                pid: process.pid,
                startedAt: serverStartedAt,
                attached: tabs.filter((t) => t.attached).length,
                tabs: tabs.length,
                paused: engine.getPausedTabIds(),
              }),
            },
          ],
        };
      }
      if (action === 'list') {
        const tabs = await engine.listTabs();
        return { content: [{ type: 'text', text: JSON.stringify(tabs) }] };
      }
      if (action === 'create') {
        const tab = await engine.createTab(url, active ?? true);
        return { content: [{ type: 'text', text: JSON.stringify(tab) }] };
      }
      const targetId = await engine.resolveTargetTabId(tabId);
      if (action === 'activate') await engine.activateTab(targetId);
      else if (action === 'close') await engine.closeTab(targetId);
      else await engine.detachTab(targetId);
      return { content: [{ type: 'text', text: `✓ ${action} tab=${targetId}` }] };
    },
  );

  // 2. browser_navigate
  server.tool(
    'browser_navigate',
    'Navigate to http/https URL or history (back/forward/reload).',
    {
      tabId: z.number().int().optional(),
      url: z.string().optional(),
      history: z.enum(['back', 'forward', 'reload']).optional(),
      observe: z.enum(['interactive', 'full', 'delta', 'none']).optional(),
    },
    async ({ tabId, url, history, observe }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = url
        ? await engine.navigate(targetId, { kind: 'url', url }, { observe: observe ?? 'interactive' })
        : await engine.navigate(
            targetId,
            { kind: history ?? 'reload' },
            { observe: observe ?? 'interactive' },
          );
      const line = `${formatReceiptLine(receipt)}${formatAlertLine(receipt.diagnosticAlert)}`;
      if (receipt.observation) {
        return {
          content: [
            { type: 'text', text: line },
            ...buildObservationContent(receipt.observation),
          ],
        };
      }
      return { content: [{ type: 'text', text: line }] };
    },
  );

  // 3. browser_observe
  server.tool(
    'browser_observe',
    'AXTree with stable refs (interactive default; query, scopeRef, delta).',
    {
      tabId: z.number().int().optional(),
      mode: z.enum(['interactive', 'full', 'delta']).optional(),
      query: z.string().optional(),
      scopeRef: z.string().optional(),
      maxDepth: z.number().int().positive().optional(),
      maxLines: z.number().int().positive().optional(),
      maxChars: z.number().int().positive().optional(),
      offsetLines: z.number().int().min(0).optional(),
      includeScreenshot: z.boolean().optional(),
      fullPage: z.boolean().optional(),
    },
    async ({
      tabId,
      mode,
      query,
      scopeRef,
      maxDepth,
      maxLines,
      maxChars,
      offsetLines,
      includeScreenshot,
      fullPage,
    }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const obs = await engine.observe(targetId, {
        mode: mode ?? 'interactive',
        query,
        scopeRef,
        maxDepth,
        maxLines,
        maxChars,
        offsetLines,
        includeScreenshot,
        fullPage,
      });
      return { content: buildObservationContent(obs) };
    },
  );

  // 4. browser_read
  server.tool(
    'browser_read',
    'Read page/element text, html, value, checked, or attribute without AXTree.',
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      kind: z.enum(['text', 'html', 'value', 'checked', 'attribute']).optional(),
      attribute: z.string().optional(),
      maxChars: z.number().int().positive().optional(),
    },
    async ({ tabId, ref, kind, attribute, maxChars }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const receipt = await engine.read(targetId, { ref, kind, attribute, maxChars });
      if (receipt.kind === 'finished') {
        const meta = receipt.truncated ? ' [truncated]' : '';
        return {
          content: [
            { type: 'text', text: `${receipt.observedValue ?? ''}${meta}` },
          ],
        };
      }
      return { content: [{ type: 'text', text: formatReceiptLine(receipt) }] };
    },
  );

  // 5. browser_act (unified single-step or multi-step batch runner)
  server.tool(
    'browser_act',
    'Run 1+ steps with tripwires and auto-delta. Drag uses fromRef/toRef or points.',
    {
      tabId: z.number().int().optional(),
      steps: z.array(FlatStepSchema).min(1).max(25),
      observe: z.enum(['delta', 'none', 'interactive', 'full']).optional(),
      timeoutMs: z.number().int().positive().optional(),
    },
    async ({ tabId, steps, observe, timeoutMs }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const programSteps = steps.map(toProgramStep);
      const result = await engine.runProgram(targetId, programSteps, {
        timeoutMs,
        observe: observe as ObserveMode | undefined,
      });

      const lines = result.stepReceipts.map(formatReceiptLine);
      if (result.endedBy !== 'completed') {
        lines.push(
          `endedBy=${result.endedBy} (${result.completedSteps}/${result.totalSteps})${result.message ? ` ${result.message}` : ''}`,
        );
      }
      const text = `${lines.join('\n')}${formatAlertLine(result.diagnosticAlert)}`;
      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
      > = [{ type: 'text', text }];
      if (result.finalObservation) {
        content.push(...buildObservationContent(result.finalObservation));
      }
      return { content };
    },
  );

  // 6. browser_capture
  server.tool(
    'browser_capture',
    'Capture screenshot (default jpeg ≤1568px, password-redacted) or PDF export.',
    {
      tabId: z.number().int().optional(),
      format: z.enum(['jpeg', 'png', 'pdf']).optional(),
      quality: z.number().int().min(10).max(100).optional(),
      maxDimension: z.number().int().positive().optional(),
      fullPage: z.boolean().optional(),
      ref: z.string().optional(),
      landscape: z.boolean().optional(),
      printBackground: z.boolean().optional(),
      preferCssPageSize: z.boolean().optional(),
      redactPasswords: z.boolean().optional(),
      outputPath: z.string().optional(),
    },
    async ({
      tabId,
      format,
      quality,
      maxDimension,
      fullPage,
      ref,
      landscape,
      printBackground,
      preferCssPageSize,
      redactPasswords,
      outputPath,
    }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const fmt = format ?? 'jpeg';
      if (fmt === 'pdf') {
        const pdf = await engine.capturePdf(targetId, {
          printBackground,
          preferCssPageSize,
          landscape,
        });
        if (outputPath) {
          await fs.mkdir(path.dirname(outputPath), { recursive: true });
          await fs.writeFile(outputPath, Buffer.from(pdf.base64, 'base64'));
          return {
            content: [
              { type: 'text', text: `✓ pdf ${pdf.bytes}B -> ${outputPath}` },
            ],
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ tabId: targetId, format: 'pdf', bytes: pdf.bytes, base64: pdf.base64 }),
            },
          ],
        };
      }

      const shot = await engine.capture(targetId, {
        fullPage,
        ref,
        redactPasswords: redactPasswords ?? true,
        format: fmt,
        quality: quality ?? 80,
        maxDimension: maxDimension ?? (fmt === 'jpeg' ? 1568 : undefined),
      });
      let savedNote = '';
      if (outputPath) {
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        await fs.writeFile(outputPath, Buffer.from(shot.base64, 'base64'));
        savedNote = ` -> ${outputPath}`;
      }
      const dims = shot.width && shot.height ? ` ${shot.width}x${shot.height}` : '';
      const redactNote = shot.redactionsPresent ? ' [password-redacted]' : '';
      return {
        content: [
          { type: 'text', text: `✓ capture ${fmt}${dims}${redactNote}${savedNote}` },
          { type: 'image', data: shot.base64, mimeType: shot.mimeType },
        ],
      };
    },
  );

  // 7. browser_upload
  server.tool(
    'browser_upload',
    'Upload local file(s) via file input, trigger, or dropzone (ref or x,y).',
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      files: z.array(z.string()).min(1),
      observe: z.enum(['delta', 'none', 'interactive', 'full']).optional(),
    },
    async ({ tabId, ref, x, y, files, observe }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const diagWatermark = engine.diagnostics.snapshotWatermark(targetId);
      const receipt = await engine.uploadFiles(targetId, {
        ref,
        x,
        y,
        files,
        observeAfter: false,
      });
      const observation =
        receipt.kind === 'finished'
          ? await engine.observeAfterAction(targetId, observe ?? 'delta')
          : undefined;
      const alert = engine.diagnostics.getAlertsSince(targetId, diagWatermark);
      const text = `${formatReceiptLine(receipt)}${formatAlertLine(alert)}`;
      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
      > = [{ type: 'text', text }];
      if (observation) content.push(...buildObservationContent(observation));
      return { content };
    },
  );

  // 8. browser_download
  server.tool(
    'browser_download',
    'Click ref or (x,y) to save download (http, blob:, data:).',
    {
      tabId: z.number().int().optional(),
      ref: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      outputPath: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
      observe: z.enum(['delta', 'none', 'interactive', 'full']).optional(),
    },
    async ({ tabId, ref, x, y, outputPath, timeoutMs, observe }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const diagWatermark = engine.diagnostics.snapshotWatermark(targetId);
      const res = await engine.download(targetId, {
        ref,
        x,
        y,
        timeoutMs,
        observeAfter: false,
      });
      let savedPath: string | undefined;
      if (res.receipt.kind === 'finished' && res.base64 !== undefined) {
        const safeFilename = path
          .basename(res.suggestedFilename || `download-${Date.now()}`)
          .replace(/[^\w.\-]/g, '_');
        savedPath =
          outputPath ??
          path.join(
            os.tmpdir(),
            'browser-baton-downloads',
            safeFilename || `download-${Date.now()}`,
          );
        await fs.mkdir(path.dirname(savedPath), { recursive: true });
        await fs.writeFile(savedPath, Buffer.from(res.base64, 'base64'));
      }
      const finalReceipt =
        res.receipt.kind === 'finished' && !savedPath
          ? {
              ...res.receipt,
              kind: 'failed' as const,
              reason: 'download_unreadable',
              message: 'Download finished without capturing file bytes.',
            }
          : res.receipt;
      const observation =
        finalReceipt.kind === 'finished'
          ? await engine.observeAfterAction(targetId, observe ?? 'none')
          : undefined;
      const alert = engine.diagnostics.getAlertsSince(targetId, diagWatermark);
      const savedNote = savedPath ? ` ${finalReceipt.bytes ?? 0}B -> ${savedPath}` : '';
      const text = `${formatReceiptLine(finalReceipt)}${savedNote}${formatAlertLine(alert)}`;
      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
      > = [{ type: 'text', text }];
      if (observation) content.push(...buildObservationContent(observation));
      return { content };
    },
  );

  // 9. browser_wait_for_resume
  server.tool(
    'browser_wait_for_resume',
    'Wait for user to finish manual control (login/2FA/CAPTCHA) and return fresh observation.',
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
      const content: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
      > = [{ type: 'text', text: formatReceiptLine(receipt) }];
      if (receipt.observation) content.push(...buildObservationContent(receipt.observation));
      return { content };
    },
  );

  // 10. browser_console (P1)
  server.tool(
    'browser_console',
    'Read tab console logs and uncaught exceptions.',
    {
      tabId: z.number().int().optional(),
      errorsOnly: z.boolean().optional(),
      filter: z.string().optional(),
      limit: z.number().int().positive().optional(),
      clear: z.boolean().optional(),
    },
    async ({ tabId, errorsOnly, filter, limit, clear }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const entries = await engine.getConsole(targetId, {
        errorsOnly,
        filter,
        limit,
        clear,
      });
      const text = entries.length
        ? entries
            .map(
              (e) =>
                `[${e.type}] ${e.text}${e.location ? ` (${e.location})` : ''}`,
            )
            .join('\n')
        : '(no console messages)';
      return { content: [{ type: 'text', text }] };
    },
  );

  // 11. browser_network (P1)
  server.tool(
    'browser_network',
    'List network requests or inspect one requestId (headers redacted by default, optional body).',
    {
      tabId: z.number().int().optional(),
      requestId: z.number().int().positive().optional(),
      includeBody: z.boolean().optional(),
      includeStatic: z.boolean().optional(),
      errorsOnly: z.boolean().optional(),
      filter: z.string().optional(),
      limit: z.number().int().positive().optional(),
      maxChars: z.number().int().positive().optional(),
      includeAuthHeaders: z.boolean().optional(),
      clear: z.boolean().optional(),
    },
    async ({
      tabId,
      requestId,
      includeBody,
      includeStatic,
      errorsOnly,
      filter,
      limit,
      maxChars,
      includeAuthHeaders,
      clear,
    }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      if (requestId !== undefined) {
        const detail = await engine.getNetworkDetail(targetId, requestId, {
          includeBody,
          includeAuthHeaders,
          maxChars,
        });
        return { content: [{ type: 'text', text: JSON.stringify(detail, null, 2) }] };
      }
      const list = await engine.listNetwork(targetId, {
        includeStatic,
        errorsOnly,
        filter,
        limit,
        clear,
      });
      const text = list.length
        ? list
            .map((r) => {
              const status = r.status ?? r.failed ?? 'pending';
              const dur = r.durationMs !== undefined ? ` ${r.durationMs}ms` : '';
              return `#${r.id} ${r.method} ${status}${dur} ${r.url}`;
            })
            .join('\n')
        : '(no requests)';
      return { content: [{ type: 'text', text }] };
    },
  );

  // 12. browser_eval (P1)
  server.tool(
    'browser_eval',
    'Run JavaScript expression or (async) function in the page (optionally bound to ref).',
    {
      tabId: z.number().int().optional(),
      expression: z.string(),
      ref: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
      maxChars: z.number().int().positive().optional(),
    },
    async ({ tabId, expression, ref, timeoutMs, maxChars }) => {
      const targetId = await engine.resolveTargetTabId(tabId);
      const res = await engine.evalInPage(targetId, {
        expression,
        ref,
        timeoutMs,
        maxChars,
      });
      if (!res.ok) {
        return {
          content: [{ type: 'text', text: `✗ eval error: ${res.error ?? 'failed'}` }],
          isError: true,
        };
      }
      const suffix = res.truncated ? ' [truncated]' : '';
      return {
        content: [{ type: 'text', text: `${res.value ?? 'undefined'}${suffix}` }],
      };
    },
  );

  return server;
}
