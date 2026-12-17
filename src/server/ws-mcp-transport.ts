import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { WebSocket } from 'ws';

export class WebSocketMcpTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;

  private started = false;
  private closed = false;
  private readonly earlyQueue: JSONRPCMessage[] = [];

  constructor(private readonly socket: WebSocket) {
    this.socket.on('message', (raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as JSONRPCMessage;
          if (this.started && this.onmessage) {
            this.onmessage(msg);
          } else {
            this.earlyQueue.push(msg);
          }
        } catch (err) {
          this.onerror?.(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });

    this.socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.onclose?.();
      }
    });

    this.socket.on('error', (err) => {
      this.onerror?.(err instanceof Error ? err : new Error(String(err)));
    });
  }

  async start(): Promise<void> {
    this.started = true;
    while (this.earlyQueue.length > 0 && this.onmessage) {
      const next = this.earlyQueue.shift()!;
      this.onmessage(next);
    }
  }

  async send(
    message: JSONRPCMessage,
    _options?: TransportSendOptions,
  ): Promise<void> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error('Client WebSocket is not open.');
    }
    await new Promise<void>((resolve, reject) => {
      this.socket.send(JSON.stringify(message), (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (
        this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING
      ) {
        this.socket.close();
      }
    } catch {
      // ignore
    }
    this.onclose?.();
  }
}
