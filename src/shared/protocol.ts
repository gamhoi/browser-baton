export type ElementRef = string;

export type PointerMotionProfile = 'natural' | 'subtle' | 'instant';

export type TypingMode = 'human' | 'fast' | 'instant';

export type MouseButton = 'left' | 'right' | 'middle';

export interface Viewport {
  deviceScaleFactor: number;
  scrollX: number;
  scrollY: number;
  scrollMaxY: number;
  pixelWidth: number;
  pixelHeight: number;
}

export type ObservationSignalKind =
  | 'passwordInputPresent'
  | 'oneTimeCodeInputPresent'
  | 'ccNumberInputPresent'
  | 'checkoutPage'
  | 'signInPage'
  | 'botCheck'
  | 'nativeDialog';

export type OverlayMode =
  | 'agent_idle'
  | 'agent_acting'
  | 'user_control'
  | 'approval_required';

export type TransitionKind = 'navigation' | 'render' | 'noNavigation';

export type ReadinessKind = 'ready' | 'bounded';

export interface ObservationSignal {
  kind: ObservationSignalKind;
  detail?: string;
}

export interface RefEntry {
  ref: ElementRef;
  tabId: number;
  frameId: string;
  loaderId?: string;
  sessionId?: string;
  backendNodeId: number;
  role: string;
  name: string;
  tagName?: string;
  value?: string;
  generation: number;
}

export type ObserveTreeMode = 'interactive' | 'full';

export type ObserveMode = 'interactive' | 'full' | 'delta' | 'none';

export interface ObservationDeltaSummary {
  added: number;
  changed: number;
  removed: number;
  unchanged: boolean;
  urlChanged?: boolean;
  viewportChanged?: boolean;
}

export interface ConsoleEntry {
  seq: number;
  type: 'log' | 'info' | 'warning' | 'error' | 'debug' | 'uncaught';
  text: string;
  location?: string;
  timestamp: number;
}

export interface NetworkEntrySummary {
  id: number;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  statusText?: string;
  failed?: string;
  durationMs?: number;
  bytes?: number;
  timestamp: number;
}

export interface NetworkEntryDetail extends NetworkEntrySummary {
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
  mimeType?: string;
  body?: string;
  bodyTruncated?: boolean;
  bodyNote?: string;
}

export interface DiagnosticAlert {
  errorCount: number;
  failedRequestCount: number;
  summary: string;
}

export interface EvalResult {
  ok: boolean;
  value?: string;
  type?: string;
  truncated?: boolean;
  error?: string;
}

export interface ObservationResult {
  tabId: number;
  url: string;
  title: string;
  generation: number;
  viewport: Viewport;
  signals: ObservationSignal[];
  treeText: string;
  refCount: number;
  mode?: 'interactive' | 'full' | 'delta';
  deltaSummary?: ObservationDeltaSummary;
  screenshotBase64?: string;
  screenshotMimeType?: 'image/png' | 'image/jpeg';
  redactionsPresent?: boolean;
  truncated?: boolean;
  nextOffset?: number;
  totalLines?: number;
}

export interface ObscuredByInfo {
  tag: string;
  id?: string;
  role?: string;
  text?: string;
}

export interface NativeDialogInfo {
  dialogId?: string;
  type: string;
  title?: string;
  subtitle?: string;
}

export type SelectRefusedReason =
  | 'target_not_native_select'
  | 'select_disabled'
  | 'option_disabled'
  | 'option_not_found'
  | 'option_ambiguous'
  | 'unreachable';

export type ElementReadKind = 'text' | 'html' | 'value' | 'checked' | 'attribute';

export type PageReadKind = 'text' | 'html';

export type ReceiptKind =
  | 'finished'
  | 'actionRefused'
  | 'obscuredBy'
  | 'selectRefused'
  | 'staleRef'
  | 'userPaused'
  | 'approvalRequired'
  | 'failed';

export interface TypedReceipt {
  kind: ReceiptKind;
  action: string;
  tabId: number;
  changed?: boolean;
  observedValue?: string;
  selected?: string;
  alreadyApplied?: boolean;
  options?: string[];
  reason?: string;
  obscuredBy?: ObscuredByInfo;
  message?: string;
  transition?: TransitionKind;
  readiness?: ReadinessKind;
  openedNewTab?: boolean;
  userActionRequired?: boolean;
  nativeDialog?: NativeDialogInfo;
  suggestedFilename?: string;
  downloadUrl?: string;
  bytes?: number;
  outputPath?: string;
  truncated?: boolean;
  diagnosticAlert?: DiagnosticAlert;
  observation?: ObservationResult;
}

export interface OopifSessionInfo {
  sessionId: string;
  targetId: string;
  url: string;
}

export interface TabInfo {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  attached: boolean;
  groupId?: number;
}

export type PointerEventKind = 'move' | 'down' | 'up';

export interface OverlayPointerStep {
  kind: PointerEventKind;
  x: number;
  y: number;
}

export type WaitCondition =
  | { kind: 'delay'; durationMs: number }
  | { kind: 'textPresent'; text: string }
  | { kind: 'textAbsent'; text: string }
  | { kind: 'domStable'; quietMs?: number }
  | { kind: 'networkIdle' }
  | {
      kind: 'elementState';
      ref: ElementRef;
      state: 'visible' | 'hidden' | 'enabled' | 'valueEquals';
      expectedValue?: string;
    };

export type ProgramStep =
  | { kind: 'observe'; includeScreenshot?: boolean; mode?: ObserveTreeMode }
  | {
      kind: 'click';
      ref?: ElementRef;
      x?: number;
      y?: number;
      button?: MouseButton;
      clickCount?: number;
      holdMs?: number;
      motionProfile?: PointerMotionProfile;
      requireApproval?: boolean;
      approvalPrompt?: string;
    }
  | {
      kind: 'hover';
      ref?: ElementRef;
      x?: number;
      y?: number;
      motionProfile?: PointerMotionProfile;
    }
  | {
      kind: 'drag';
      fromRef?: ElementRef;
      toRef?: ElementRef;
      fromX?: number;
      fromY?: number;
      toX?: number;
      toY?: number;
      points?: Array<{ x: number; y: number }>;
      button?: MouseButton;
      motionProfile?: PointerMotionProfile;
    }
  | {
      kind: 'fill';
      ref?: ElementRef;
      x?: number;
      y?: number;
      value: string;
      clear?: boolean;
      submit?: boolean;
      typingMode?: TypingMode;
    }
  | {
      kind: 'select';
      ref: ElementRef;
      value: string;
    }
  | {
      kind: 'press';
      key: string;
      ref?: ElementRef;
    }
  | {
      kind: 'scroll';
      direction?: 'up' | 'down' | 'left' | 'right';
      pixels?: number;
      edge?: 'top' | 'bottom';
      ref?: ElementRef;
      x?: number;
      y?: number;
    }
  | {
      kind: 'check';
      ref: ElementRef;
      checked: boolean;
    }
  | {
      kind: 'read';
      ref?: ElementRef;
      readKind?: ElementReadKind;
      attribute?: string;
      maxChars?: number;
    }
  | {
      kind: 'navigate';
      url?: string;
      history?: 'back' | 'forward' | 'reload';
    }
  | {
      kind: 'wait';
      condition: WaitCondition;
      timeoutMs?: number;
    };

export type ProgramEndedBy =
  | 'completed'
  | 'siteChanged'
  | 'documentChanged'
  | 'newTabOpened'
  | 'actionRefused'
  | 'obscuredBy'
  | 'selectRefused'
  | 'staleRef'
  | 'signIn'
  | 'checkout'
  | 'botCheck'
  | 'nativeDialog'
  | 'userPaused'
  | 'approvalRequired'
  | 'timedOut'
  | 'stepLimit'
  | 'failed';

export interface ProgramResult {
  completedSteps: number;
  totalSteps: number;
  endedBy: ProgramEndedBy;
  stepReceipts: TypedReceipt[];
  finalObservation?: ObservationResult;
  diagnosticAlert?: DiagnosticAlert;
  message?: string;
}

export type HostMethod =
  | 'tabs.list'
  | 'tabs.create'
  | 'tabs.activate'
  | 'tabs.close'
  | 'tabs.attach'
  | 'tabs.detach'
  | 'tabs.sessions'
  | 'overlay.pointer'
  | 'overlay.state'
  | 'overlay.requestApproval'
  | 'input.bracketStart'
  | 'input.bracketEnd';

export interface HostCallParamsMap {
  'tabs.list': Record<string, never>;
  'tabs.create': { url?: string; active?: boolean };
  'tabs.activate': { tabId: number };
  'tabs.close': { tabId: number };
  'tabs.attach': { tabId: number };
  'tabs.detach': { tabId: number };
  'tabs.sessions': { tabId: number };
  'overlay.pointer': { tabId: number; steps: OverlayPointerStep[] };
  'overlay.state': {
    tabId: number;
    shown: boolean;
    active: boolean;
    mode?: OverlayMode;
    statusText?: string;
  };
  'overlay.requestApproval': {
    tabId: number;
    approvalId: string;
    title: string;
    detail?: string;
  };
  'input.bracketStart': { tabId: number };
  'input.bracketEnd': { tabId: number };
}

export type ServerToExtensionMessage =
  | {
      type: 'cdp.send';
      id: string;
      tabId: number;
      method: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    }
  | {
      type: 'host.call';
      id: string;
      method: HostMethod;
      params: Record<string, unknown>;
    }
  | {
      type: 'ping';
      ts: number;
    };

export type ExtensionToServerMessage =
  | {
      type: 'hello';
      extensionVersion: string;
      chromeVersion?: string;
      tabs: TabInfo[];
    }
  | {
      type: 'cdp.response';
      id: string;
      result?: unknown;
      error?: string;
    }
  | {
      type: 'cdp.event';
      tabId: number;
      method: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    }
  | {
      type: 'host.response';
      id: string;
      result?: unknown;
      error?: string;
    }
  | {
      type: 'tab.detached';
      tabId: number;
      reason: string;
    }
  | {
      type: 'takeover.userPaused';
      tabId: number;
    }
  | {
      type: 'takeover.userResumed';
      tabId: number;
      reason?: string;
    }
  | {
      type: 'approval.decision';
      tabId: number;
      approvalId: string;
      approved: boolean;
    }
  | {
      type: 'pong';
      ts: number;
    };
