import type { HostCallParamsMap, HostMethod } from '../shared/protocol.js';

export type CdpEventListener = (event: {
  tabId: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}) => void;

export type TabDetachedListener = (event: { tabId: number; reason: string }) => void;

export type UserPausedListener = (event: { tabId: number }) => void;

export type UserResumedListener = (event: { tabId: number; reason?: string }) => void;

export type ApprovalDecisionListener = (event: {
  tabId: number;
  approvalId: string;
  approved: boolean;
}) => void;

export interface CdpTransport {
  isConnected(): boolean;
  send<T = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T>;
  hostCall<M extends HostMethod>(
    method: M,
    params: HostCallParamsMap[M],
  ): Promise<unknown>;
  onEvent(listener: CdpEventListener): () => void;
  onTabDetached?(listener: TabDetachedListener): () => void;
  onUserPaused?(listener: UserPausedListener): () => void;
  onUserResumed?(listener: UserResumedListener): () => void;
  onApprovalDecision?(listener: ApprovalDecisionListener): () => void;
}
