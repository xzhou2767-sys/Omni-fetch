import { AppError } from '../core/errors.js';

export const CDP_MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface CapturedCdpResponse {
  url: string;
  mimeType: string;
  status: number;
  bytes: number;
  truncated: boolean;
  body?: string;
  readError?: string;
}

export type CdpResponseFilter = (url: string, mimeType: string, status: number) => boolean;

interface PendingCommand {
  resolve: (value: any) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, PendingCommand>();
  private trackedMeta = new Map<string, { url: string; mimeType: string; status: number }>();
  private captured: CapturedCdpResponse[] = [];
  private inFlightReads: Promise<void>[] = [];
  private filterFn: CdpResponseFilter = () => false;
  private maxBodyBytes = CDP_MAX_BODY_BYTES;
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener('message', this.onMessage);
    this.ws.addEventListener('close', this.onClose);
    this.ws.addEventListener('error', this.onError);
  }

  static async connectToPage(
    port: number,
    options: { createTab?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ client: CdpClient; targetId: string }> {
    const timeoutMs = options.timeoutMs ?? 10_000;
    const fetchSig = options.signal
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), options.signal])
      : AbortSignal.timeout(timeoutMs);

    let target: { id: string; webSocketDebuggerUrl?: string } | undefined;
    if (options.createTab) {
      const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
        method: 'PUT',
        signal: fetchSig,
      });
      if (res.ok) target = (await res.json()) as any;
    }
    if (!target) {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: fetchSig });
      if (!res.ok) {
        throw new AppError('network_error', `无法查询 CDP 目标列表 (HTTP ${res.status})`);
      }
      const list = (await res.json()) as Array<{ id: string; type?: string; webSocketDebuggerUrl?: string }>;
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? list.find((t) => t.webSocketDebuggerUrl);
    }
    if (!target?.webSocketDebuggerUrl) {
      throw new AppError('network_error', '未找到可用的 CDP 页面 WebSocket 地址');
    }

    const client = await CdpClient.connectWs(target.webSocketDebuggerUrl, timeoutMs, options.signal);
    return { client, targetId: target.id };
  }

  static async connectWs(
    wsUrl: string,
    timeoutMs = 10_000,
    signal?: AbortSignal,
  ): Promise<CdpClient> {
    if (signal?.aborted) {
      throw new AppError('timeout', 'CDP 连接已取消');
    }
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        try { ws.close(); } catch { /* ignore */ }
        reject(new AppError('timeout', 'CDP WebSocket 连接超时'));
      }, timeoutMs);
      const onAbort = () => {
        cleanup();
        try { ws.close(); } catch { /* ignore */ }
        reject(new AppError('timeout', 'CDP WebSocket 连接已取消'));
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new AppError('network_error', 'CDP WebSocket 连接失败'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onErr);
        signal?.removeEventListener('abort', onAbort);
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onErr, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    return new CdpClient(ws);
  }

  private onMessage = (ev: MessageEvent) => {
    let msg: any;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }

    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new AppError('network_error', msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'Network.responseReceived') {
      const requestId = msg.params?.requestId;
      const resp = msg.params?.response;
      if (typeof requestId === 'string' && resp) {
        const url = String(resp.url ?? '');
        const mimeType = String(resp.mimeType ?? '');
        const status = Number(resp.status ?? 0);
        if (this.filterFn(url, mimeType, status)) {
          this.trackedMeta.set(requestId, { url, mimeType, status });
        }
      }
    } else if (msg.method === 'Network.loadingFinished') {
      const requestId = msg.params?.requestId;
      if (typeof requestId !== 'string') return;
      const meta = this.trackedMeta.get(requestId);
      if (!meta) return;
      this.trackedMeta.delete(requestId);

      const readTask = this.send('Network.getResponseBody', { requestId }, 5000)
        .then((res: { body?: string; base64Encoded?: boolean }) => {
          const decoded = res?.base64Encoded
            ? Buffer.from(res.body ?? '', 'base64').toString('utf8')
            : String(res?.body ?? '');
          const rawBytes = Buffer.byteLength(decoded, 'utf8');
          const truncated = rawBytes > this.maxBodyBytes;
          const body = truncated
            ? Buffer.from(decoded, 'utf8').subarray(0, this.maxBodyBytes).toString('utf8')
            : decoded;
          this.captured.push({
            url: meta.url,
            mimeType: meta.mimeType,
            status: meta.status,
            bytes: rawBytes,
            truncated,
            body,
          });
        })
        .catch((err: unknown) => {
          this.captured.push({
            url: meta.url,
            mimeType: meta.mimeType,
            status: meta.status,
            bytes: 0,
            truncated: false,
            readError: err instanceof Error ? err.message : String(err),
          });
        });
      this.inFlightReads.push(readTask);
    }
  };

  private onClose = () => {
    this.rejectAllPending(new AppError('network_error', 'CDP 连接已关闭'));
  };

  private onError = () => {
    this.rejectAllPending(new AppError('network_error', 'CDP WebSocket 发生错误'));
  };

  private rejectAllPending(err: Error) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<any> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new AppError('network_error', 'CDP WebSocket 未处于打开状态');
    }
    if (signal?.aborted) {
      throw new AppError('timeout', `CDP 操作已取消 (${method})`);
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(new AppError('timeout', `CDP 命令超时: ${method}`));
      }, timeoutMs);
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(new AppError('timeout', `CDP 命令已取消: ${method}`));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (v) => {
          cleanup();
          resolve(v);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
        timer,
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async startPassiveCapture(
    filterFn: CdpResponseFilter,
    maxBodyBytes = CDP_MAX_BODY_BYTES,
    signal?: AbortSignal,
  ): Promise<void> {
    this.trackedMeta.clear();
    this.captured = [];
    this.inFlightReads = [];
    this.filterFn = filterFn;
    this.maxBodyBytes = Math.min(maxBodyBytes, CDP_MAX_BODY_BYTES);
    await this.send('Network.enable', {}, 10_000, signal);
    await this.send('Page.enable', {}, 10_000, signal);
  }

  async navigate(url: string, timeoutMs = 20_000, signal?: AbortSignal): Promise<void> {
    await this.send('Page.navigate', { url }, timeoutMs, signal);
  }

  async evaluate<T = unknown>(
    expression: string,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs,
      signal,
    );
    if (res?.exceptionDetails) {
      throw new AppError(
        'parse_failed',
        res.exceptionDetails.text || '页面表达式执行失败',
      );
    }
    return res?.result?.value as T;
  }

  async flushCaptures(): Promise<CapturedCdpResponse[]> {
    await Promise.allSettled(this.inFlightReads);
    return [...this.captured];
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled(this.inFlightReads);
    this.rejectAllPending(new AppError('network_error', 'CDP 客户端已关闭'));
    this.ws.removeEventListener('message', this.onMessage);
    this.ws.removeEventListener('close', this.onClose);
    this.ws.removeEventListener('error', this.onError);
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        this.ws.addEventListener(
          'close',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
        try {
          this.ws.close();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }
}
