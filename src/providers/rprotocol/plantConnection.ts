import WebSocket from 'ws';
import type { Logger } from '../../logging.js';
import type { PlantState } from '../../domain/types.js';
import { ProviderException } from '../provider.js';
import { computeBackoff, heartbeatSendIntervalMs, isConnectionStale, livenessThresholdMs } from '../reconnect.js';
import { decodeFrame, encodeFrame, type DecodedFrame } from './framing.js';
import {
  buildHeartbeatPayload,
  buildLoginPayload,
  buildLogoutPayload,
  INFRA_TYPE,
} from './messages.js';
import { optionalFiniteNumber, type ProtoObject } from './proto.js';
import { isRpSuccess, rpCodeArray, rpFailure } from './rp.js';

export interface PlantConnectionOptions {
  name: string;
  url: string;
  ca?: Buffer;
  infraType: number;
  login: {
    user: string;
    password: string;
    systemName: string;
    appName: string;
    appVersion: string;
    aggregatedQuotes?: boolean;
  };
  logger: Logger;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  requestTimeoutMs?: number;
  stableResetMs?: number;
}

export interface LoginInfo {
  fcmId?: string;
  ibId?: string;
  uniqueUserId?: string;
  heartbeatIntervalSec: number;
}

export interface PlantCallbacks {
  onState?: (state: PlantState, error?: ProviderException) => void;
  onReady?: (info: LoginInfo) => Promise<void> | void;
  onDown?: (error?: ProviderException) => void;
  onFrame?: (frame: DecodedFrame) => void;
  onReject?: (rpCode: string[]) => void;
}

interface PendingRequest {
  id: string;
  typeName: string;
  expectTemplateId: number;
  resolve: (message: ProtoObject) => void;
  reject: (error: ProviderException) => void;
  timer: NodeJS.Timeout;
}

export class PlantConnection {
  private readonly logger: Logger;
  private readonly opts: PlantConnectionOptions;
  private callbacks: PlantCallbacks = {};
  private ws?: WebSocket;
  private generation = 0;
  private state: PlantState = 'disconnected';
  private stopped = false;
  private authFailed = false;
  private displaced = false;
  private everReady = false;
  private readyCount = 0;
  private attempt = 0;
  private pending = new Map<string, PendingRequest>();
  private requestCounter = 0;
  private loginInfo?: LoginInfo;
  private reconnectTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private watchdogTimer?: NodeJS.Timeout;
  private stableTimer?: NodeJS.Timeout;
  private lastInboundAt = 0;
  private lastSocketError?: Error;
  private startPromise?: Promise<LoginInfo>;
  private resolveStart?: (info: LoginInfo) => void;
  private rejectStart?: (error: ProviderException) => void;

  constructor(options: PlantConnectionOptions) {
    this.opts = {
      reconnectBaseMs: 1000,
      reconnectMaxMs: 30000,
      requestTimeoutMs: 15000,
      stableResetMs: 30000,
      ...options,
    };
    this.logger = options.logger.child(options.name);
    if (this.opts.ca && this.opts.url.startsWith('wss://')) {
      // Stored by reference; ws accepts a Buffer for `ca`.
    }
  }

  setCallbacks(callbacks: PlantCallbacks): void {
    this.callbacks = callbacks;
  }

  getState(): PlantState {
    return this.state;
  }

  getLoginInfo(): LoginInfo | undefined {
    return this.loginInfo;
  }

  isReady(): boolean {
    return this.state === 'ready' && this.ws?.readyState === WebSocket.OPEN;
  }

  start(): Promise<LoginInfo> {
    if (this.startPromise) return this.startPromise;
    this.stopped = false;
    this.startPromise = new Promise<LoginInfo>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
    this.openSocket();
    return this.startPromise;
  }

  allocateRequestId(prefix = 'req'): string {
    this.requestCounter += 1;
    return `${prefix}-${this.requestCounter}-${Date.now()}`;
  }

  async request(
    typeName: string,
    payload: ProtoObject,
    options: { expectTemplateId: number; timeoutMs?: number },
  ): Promise<ProtoObject> {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new ProviderException('NOT_CONNECTED', `${this.opts.name} plant is not connected`, true);
    }
    return this.rpc(typeName, payload, options);
  }

  async sendWithRequestId(typeName: string, payload: ProtoObject, requestId: string): Promise<void> {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new ProviderException('NOT_CONNECTED', `${this.opts.name} plant is not connected`, true);
    }
    const frame = encodeFrame(typeName, { ...payload, user_msg: [requestId] });
    await this.sendSocket(socket, frame);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearConnectionTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.rejectAllPending(new ProviderException('STOPPED', `${this.opts.name} plant stopped`, false));
    this.failStart(new ProviderException('STOPPED', `${this.opts.name} plant stopped`, false));

    const socket = this.ws;
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        await this.rpc('RequestLogout', buildLogoutPayload(), { expectTemplateId: 13, timeoutMs: 1000 });
      } catch {
        // Best-effort logout before closing.
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          finish();
        }, 500);
        socket.once('close', finish);
        try {
          socket.close(1000, 'shutdown');
        } catch {
          finish();
        }
      });
    } else if (socket) {
      try {
        socket.terminate();
      } catch {
        // ignore
      }
    }
    this.ws = undefined;
    this.rejectAllPending(new ProviderException('STOPPED', `${this.opts.name} plant stopped`, false));
    this.setState('stopped');
  }

  private openSocket(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.setState('connecting');
    this.generation += 1;
    const generation = this.generation;
    const wsOptions: WebSocket.ClientOptions = {
      handshakeTimeout: 15000,
      perMessageDeflate: false,
    };
    if (this.opts.url.startsWith('wss://')) {
      wsOptions.rejectUnauthorized = true;
      if (this.opts.ca) wsOptions.ca = this.opts.ca;
    }

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.opts.url, wsOptions);
    } catch (error) {
      this.lastSocketError = error instanceof Error ? error : new Error(String(error));
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    this.lastSocketError = undefined;

    socket.on('open', () => {
      if (generation !== this.generation || this.stopped) {
        try {
          socket.close();
        } catch {
          // ignore
        }
        return;
      }
      void this.handleOpen(socket, generation);
    });

    socket.on('message', (data, isBinary) => {
      if (generation !== this.generation) return;
      if (!isBinary) {
        this.logger.warn('Ignoring non-binary WebSocket message');
        return;
      }
      const buffer = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      this.handleRawFrame(buffer);
    });

    socket.on('pong', () => {
      if (generation === this.generation) this.lastInboundAt = Date.now();
    });

    socket.on('error', (error) => {
      if (generation !== this.generation) return;
      this.lastSocketError = error;
      this.logger.debug('WebSocket error', { error: error.message });
    });

    socket.on('close', (code, reason) => {
      if (generation !== this.generation) return;
      this.handleSocketClose(socket, code, reason.toString());
    });
  }

  private async handleOpen(socket: WebSocket, generation: number): Promise<void> {
    this.lastInboundAt = Date.now();
    this.setState('authenticating');
    try {
      const payload = buildLoginPayload({
        ...this.opts.login,
        infraType: this.opts.infraType,
      });
      const response = await this.rpc('RequestLogin', payload, {
        expectTemplateId: 11,
        timeoutMs: this.opts.requestTimeoutMs,
      });
      if (generation !== this.generation || this.stopped) return;

      const rp = rpCodeArray(response.rp_code);
      if (!isRpSuccess(rp)) {
        throw rpFailure(rp, `${this.opts.name} login rejected`);
      }

      const heartbeat = optionalFiniteNumber(response.heartbeat_interval, 'heartbeat_interval');
      const loginInfo: LoginInfo = {
        fcmId: typeof response.fcm_id === 'string' ? response.fcm_id : undefined,
        ibId: typeof response.ib_id === 'string' ? response.ib_id : undefined,
        uniqueUserId: typeof response.unique_user_id === 'string' ? response.unique_user_id : undefined,
        heartbeatIntervalSec: heartbeat && heartbeat > 0 ? heartbeat : 30,
      };
      this.loginInfo = loginInfo;
      this.readyCount += 1;
      this.everReady = true;
      this.setState('ready');
      this.startConnectionTimers(loginInfo);
      this.scheduleStableReset();
      this.logger.info('Plant ready', { heartbeatIntervalSec: loginInfo.heartbeatIntervalSec });
      try {
        await this.callbacks.onReady?.(loginInfo);
      } catch (error) {
        const readyError =
          error instanceof ProviderException
            ? error
            : new ProviderException('READY_FAILED', error instanceof Error ? error.message : String(error), true);
        this.logger.error('onReady callback failed', { code: readyError.code, error: readyError.message });
        if (!readyError.retryable) {
          this.authFailed = true;
          this.clearConnectionTimers();
          this.rejectAllPending(readyError);
          this.failStart(readyError);
          this.setState('auth_failed', readyError);
          try {
            socket.close(1000, 'startup failed');
          } catch {
            socket.terminate();
          }
          return;
        }
        // Retryable setup failure (e.g. subscription timeout): drop and reconnect.
        try {
          socket.terminate();
        } catch {
          // ignore
        }
        return;
      }
      if (this.resolveStart) {
        const resolve = this.resolveStart;
        this.resolveStart = undefined;
        this.rejectStart = undefined;
        resolve(loginInfo);
      }
    } catch (error) {
      if (generation !== this.generation || this.stopped) return;
      const providerError =
        error instanceof ProviderException
          ? error
          : new ProviderException('LOGIN_FAILED', error instanceof Error ? error.message : String(error), true);

      if (!providerError.retryable) {
        this.handleAuthFailure(providerError);
        return;
      }

      this.logger.warn('Login did not complete; reconnecting', { error: providerError.message });
      try {
        socket.terminate();
      } catch {
        // ignore
      }
      // Some stacks may not emit 'close' after terminate in edge cases.
      if (socket.readyState === WebSocket.CLOSED) {
        this.handleSocketClose(socket, 1006, 'login failed');
      }
    }
  }

  private async rpc(
    typeName: string,
    payload: ProtoObject,
    options: { expectTemplateId: number; timeoutMs?: number },
  ): Promise<ProtoObject> {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new ProviderException('NOT_CONNECTED', `${this.opts.name} plant is not connected`, true);
    }
    const requestId = this.allocateRequestId(typeName);
    const timeoutMs = options.timeoutMs ?? this.opts.requestTimeoutMs ?? 15000;
    const frame = encodeFrame(typeName, { ...payload, user_msg: [requestId] });

    return new Promise<ProtoObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          reject(new ProviderException('TIMEOUT', `${typeName} timed out after ${timeoutMs}ms`, true));
        }
      }, timeoutMs);
      this.pending.set(requestId, {
        id: requestId,
        typeName,
        expectTemplateId: options.expectTemplateId,
        resolve,
        reject,
        timer,
      });
      this.sendSocket(socket, frame).catch((error: unknown) => {
        const pending = this.pending.get(requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(requestId);
          pending.reject(
            new ProviderException('SEND_FAILED', error instanceof Error ? error.message : String(error), true),
          );
        }
      });
    });
  }

  private sendSocket(socket: WebSocket, frame: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      try {
        socket.send(frame, { binary: true }, (error) => {
          if (error) reject(error);
          else resolve();
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleRawFrame(raw: Buffer): void {
    this.lastInboundAt = Date.now();
    let frame: DecodedFrame;
    try {
      frame = decodeFrame(raw);
    } catch (error) {
      this.logger.warn('Failed to decode frame', {
        length: raw.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    this.handleFrame(frame);
  }

  private handleFrame(frame: DecodedFrame): void {
    const message = frame.message;

    if (frame.templateId === 77) {
      this.handleForcedLogout();
      return;
    }

    if (frame.templateId === 75) {
      const rp = rpCodeArray(message?.rp_code);
      this.logger.warn('Rithmic reject message', { rp_code: rp });
      this.callbacks.onReject?.(rp);
      return;
    }

    if (message) {
      const userMsg = Array.isArray(message.user_msg) && message.user_msg.length > 0
        ? String(message.user_msg[0])
        : undefined;
      if (userMsg) {
        const pending = this.pending.get(userMsg);
        if (pending && frame.templateId === pending.expectTemplateId) {
          clearTimeout(pending.timer);
          this.pending.delete(userMsg);
          pending.resolve(message);
          return;
        }
      }
    }

    if (frame.templateId === 19) return; // heartbeat response

    try {
      this.callbacks.onFrame?.(frame);
    } catch (error) {
      this.logger.error('Frame callback failed', error);
    }
  }

  private handleForcedLogout(): void {
    const error = new ProviderException(
      'FORCED_LOGOUT',
      'Rithmic forced logout: session displaced or maximum concurrent sessions reached',
      false,
    );
    this.displaced = true;
    this.clearConnectionTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.rejectAllPending(error);
    this.failStart(error);
    this.setState('displaced', error);
    const wasReady = this.everReady;
    try {
      this.ws?.close(1000, 'forced logout');
    } catch {
      this.ws?.terminate();
    }
    if (wasReady) this.callbacks.onDown?.(error);
  }

  private handleAuthFailure(error: ProviderException): void {
    this.authFailed = true;
    this.clearConnectionTimers();
    this.rejectAllPending(error);
    this.failStart(error);
    this.setState('auth_failed', error);
    const wasEverReady = this.everReady;
    try {
      this.ws?.close(1000, 'auth failed');
    } catch {
      this.ws?.terminate();
    }
    if (wasEverReady) this.callbacks.onDown?.(error);
  }

  private handleSocketClose(socket: WebSocket, code: number, reason: string): void {
    if (this.ws !== socket) return;
    this.ws = undefined;
    this.clearConnectionTimers();
    const wasReady = this.state === 'ready';
    const error = new ProviderException(
      'DISCONNECTED',
      this.lastSocketError
        ? `Connection lost: ${this.lastSocketError.message}`
        : `Connection closed (${code}${reason ? `: ${reason}` : ''})`,
      true,
    );
    this.rejectAllPending(error);

    if (this.stopped) {
      this.setState('stopped');
      return;
    }
    if (this.authFailed || this.displaced) return;

    this.setState('reconnecting', error);
    if (wasReady) this.callbacks.onDown?.(error);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.authFailed || this.displaced) return;
    if (this.reconnectTimer) return;
    const delay = computeBackoff(this.attempt, {
      baseMs: this.opts.reconnectBaseMs,
      maxMs: this.opts.reconnectMaxMs,
    });
    this.attempt += 1;
    this.logger.info('Scheduling reconnect', { delayMs: delay, attempt: this.attempt });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.openSocket();
    }, delay);
  }

  private startConnectionTimers(info: LoginInfo): void {
    this.clearConnectionTimers();
    const sendMs = heartbeatSendIntervalMs(info.heartbeatIntervalSec);
    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeat();
    }, sendMs);
    this.watchdogTimer = setInterval(() => {
      const threshold = livenessThresholdMs(info.heartbeatIntervalSec);
      if (isConnectionStale(Date.now(), this.lastInboundAt, threshold)) {
        this.logger.warn('Connection liveness timeout; reconnecting');
        try {
          this.ws?.terminate();
        } catch {
          // ignore
        }
      }
    }, Math.min(1000, Math.max(250, sendMs / 2)));
    this.heartbeatTimer.unref?.();
    this.watchdogTimer.unref?.();
  }

  private async sendHeartbeat(): Promise<void> {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      const requestId = this.allocateRequestId('hb');
      const frame = encodeFrame('RequestHeartbeat', {
        ...buildHeartbeatPayload(),
        user_msg: [requestId],
      });
      await this.sendSocket(socket, frame);
      try {
        socket.ping();
      } catch {
        // ignore ping errors; watchdog will handle a dead socket
      }
    } catch (error) {
      this.logger.debug('Heartbeat send failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private scheduleStableReset(): void {
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = setTimeout(() => {
      this.attempt = 0;
    }, this.opts.stableResetMs);
    this.stableTimer.unref?.();
  }

  private clearConnectionTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = undefined;
    }
  }

  private rejectAllPending(error: ProviderException): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private failStart(error: ProviderException): void {
    if (this.rejectStart) {
      const reject = this.rejectStart;
      this.resolveStart = undefined;
      this.rejectStart = undefined;
      reject(error);
    }
  }

  private setState(state: PlantState, error?: ProviderException): void {
    this.state = state;
    this.callbacks.onState?.(state, error);
  }
}

export { INFRA_TYPE };
