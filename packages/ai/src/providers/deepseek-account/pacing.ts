/**
 * Process-wide pacing for DeepSeek web API requests.
 *
 * Bursts are the most visible signature of automation and one of the main
 * triggers for DeepSeek's risk-control captchas and temporary mutes, so
 * upstream traffic is smoothed in two ways:
 *
 * - Completions are serialized: one completion runs at a time and concurrent
 *   requests queue instead of bursting.
 * - Minimum intervals are enforced between completion starts and between chat
 *   session creations.
 *
 * The pacer is adaptive: every upstream rate-limit/pressure signal doubles the
 * effective penalty from a floor up to a cap, and the penalty decays with a
 * half-life so traffic relaxes on its own afterwards.
 */

const DEFAULT_COMPLETION_INTERVAL_MS = 400;
const DEFAULT_SESSION_INTERVAL_MS = 1000;
const PENALTY_FLOOR_MS = 2000;
const PENALTY_CAP_MS = 30_000;
const PENALTY_HALF_LIFE_MS = 60_000;

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class RequestPacer {
  private completionTail: Promise<void> = Promise.resolve();
  private sessionTail: Promise<void> = Promise.resolve();
  private lastCompletionStart: number | undefined;
  private lastSessionStart: number | undefined;
  private penaltyMs = 0;
  private penaltyAt: number | undefined;

  /** Current adaptive penalty in milliseconds, decayed to now. */
  currentPenalty(now = Date.now()): number {
    if (this.penaltyMs <= 0 || this.penaltyAt === undefined) return 0;
    const elapsed = Math.max(0, now - this.penaltyAt);
    return this.penaltyMs * 0.5 ** (elapsed / PENALTY_HALF_LIFE_MS);
  }

  /** Widen the intervals after a rate-limit or pressure signal (doubling, capped, decaying). */
  noteRateLimited(now = Date.now()): void {
    const widened = Math.min(Math.max(this.currentPenalty(now) * 2, PENALTY_FLOOR_MS), PENALTY_CAP_MS);
    this.penaltyMs = widened;
    this.penaltyAt = now;
  }

  private async waitForGap(last: number | undefined, intervalMs: number, signal?: AbortSignal): Promise<void> {
    if (last === undefined) return;
    const remaining = intervalMs + this.currentPenalty() - (Date.now() - last);
    if (remaining > 0) await sleepAbortable(remaining, signal);
  }

  /** Run one completion at a time, spaced from the previous completion start. */
  async completionSlot<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    const previous = this.completionTail;
    let release!: () => void;
    this.completionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await this.waitForGap(this.lastCompletionStart, DEFAULT_COMPLETION_INTERVAL_MS, signal);
      this.lastCompletionStart = Date.now();
      return await run();
    } finally {
      release();
    }
  }

  /** Enforce the minimum interval between chat session creations. */
  async sessionSlot<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    const previous = this.sessionTail;
    let release!: () => void;
    this.sessionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await this.waitForGap(this.lastSessionStart, DEFAULT_SESSION_INTERVAL_MS, signal);
      this.lastSessionStart = Date.now();
      return await run();
    } finally {
      release();
    }
  }
}

/** One pacer shared by every DeepSeekClient in the process. */
export const sharedPacer = new RequestPacer();

// The web client reports its device (`check_device`) once per token when the page establishes
// the session, and only asks again after the session reloads or the token is rejected. Mirror
// that cadence instead of sending periodic device reports the real client never makes.
const REPORTED_DEVICE_LIMIT = 256;
const reportedDevices = new Map<string, number>();

function deviceKey(token: string, deviceId?: string): string {
  return `${deviceId ?? ''}\u0000${token}`;
}

/** True when this process already reported (or received rotation for) the token's device. */
export function isDeviceReported(token: string, deviceId?: string): boolean {
  return reportedDevices.has(deviceKey(token, deviceId));
}

/** Remember that `check_device` ran for this token, keeping the most recent entries bounded. */
export function markDeviceReported(token: string, deviceId?: string): void {
  const key = deviceKey(token, deviceId);
  reportedDevices.delete(key);
  if (reportedDevices.size >= REPORTED_DEVICE_LIMIT) {
    const oldest = reportedDevices.keys().next().value;
    if (oldest !== undefined) reportedDevices.delete(oldest);
  }
  reportedDevices.set(key, Date.now());
}
