export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  random?: () => number;
}

/**
 * Exponential backoff with equal-jitter (50%..100% of the capped delay).
 * Deterministic when `random` is injected.
 */
export function computeBackoff(attempt: number, options: BackoffOptions = {}): number {
  const baseMs = Math.max(25, options.baseMs ?? 1000);
  const maxMs = Math.max(baseMs, options.maxMs ?? 30000);
  const random = options.random ?? Math.random;
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.min(safeAttempt, 20));
  const jitter = 0.5 + 0.5 * Math.min(1, Math.max(0, random()));
  return Math.round(exponential * jitter);
}

export function heartbeatSendIntervalMs(heartbeatIntervalSec: number): number {
  const intervalMs = Number.isFinite(heartbeatIntervalSec) && heartbeatIntervalSec > 0
    ? heartbeatIntervalSec * 1000
    : 30000;
  const clamped = Math.max(1000, Math.min(300000, intervalMs));
  return Math.max(1000, Math.min(30000, clamped / 2));
}

export function livenessThresholdMs(heartbeatIntervalSec: number): number {
  const intervalMs = Number.isFinite(heartbeatIntervalSec) && heartbeatIntervalSec > 0
    ? heartbeatIntervalSec * 1000
    : 30000;
  return Math.max(10000, intervalMs * 2 + 5000);
}

export function isConnectionStale(nowMs: number, lastInboundAtMs: number, thresholdMs: number): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(lastInboundAtMs)) return false;
  if (lastInboundAtMs <= 0) return true;
  return nowMs - lastInboundAtMs > thresholdMs;
}
