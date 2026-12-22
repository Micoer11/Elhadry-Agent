export class DeepSeekError extends Error {
  status?: number;
  code?: number;
  bizCode?: number;
  /** DeepSeek trace id (`x-ds-trace-id`) when the failed request returned one. */
  traceId?: string;
  /** API path of the failed request (never includes credentials). */
  endpoint?: string;
  details?: unknown;

  constructor(
    message: string,
    init: { status?: number; code?: number; bizCode?: number; traceId?: string; endpoint?: string; details?: unknown } = {},
  ) {
    super(message);
    this.name = 'DeepSeekError';
    this.status = init.status;
    this.code = init.code;
    this.bizCode = init.bizCode;
    this.traceId = init.traceId;
    this.endpoint = init.endpoint;
    this.details = init.details;
  }
}

export class DeepSeekAuthError extends DeepSeekError {
  constructor(
    message: string,
    init: { status?: number; code?: number; bizCode?: number; traceId?: string; endpoint?: string; details?: unknown } = {},
  ) {
    super(message, init);
    this.name = 'DeepSeekAuthError';
  }
}

export class DeepSeekApiError extends DeepSeekError {
  constructor(
    message: string,
    init: { status?: number; code?: number; bizCode?: number; traceId?: string; endpoint?: string; details?: unknown } = {},
  ) {
    super(message, init);
    this.name = 'DeepSeekApiError';
  }
}

export type DeepSeekRestrictionKind = 'muted' | 'banned' | 'risk-device';

/**
 * Raised when DeepSeek has temporarily muted the account (for example
 * `chat.mute.mute_until` in `users/current` / `chat/status`, completion
 * `biz_code=5`) or permanently restricts it (`USER_IS_BANNED` /
 * `RISK_DEVICE_DETECTED`).
 *
 * A temporary mute is an account-level restriction enforced by DeepSeek. It is
 * not an expired token: logging in again or retrying does not lift it, and
 * repeated attempts while muted only add more risk-control pressure. The user
 * has to wait until `muteUntil` (when known) before sending messages again.
 */
export class DeepSeekMutedError extends DeepSeekError {
  /** End of the temporary restriction (Unix epoch milliseconds) when DeepSeek reports it. */
  muteUntil?: number;
  muteMessage: string | null;
  restriction: DeepSeekRestrictionKind;

  constructor(
    message: string,
    init: {
      status?: number;
      code?: number;
      bizCode?: number;
      details?: unknown;
      muteUntil?: number;
      muteMessage?: string | null;
      restriction?: DeepSeekRestrictionKind;
    } = {},
  ) {
    super(message, init);
    this.name = 'DeepSeekMutedError';
    this.muteUntil = init.muteUntil;
    this.muteMessage = init.muteMessage ?? null;
    this.restriction = init.restriction ?? 'muted';
  }
}

export function isMutedError(error: unknown): error is DeepSeekMutedError {
  return error instanceof DeepSeekMutedError;
}

export interface DeepSeekMuteState {
  isMuted: boolean;
  /** Unix epoch milliseconds when known. */
  muteUntil?: number;
  message?: string | null;
}

/** Normalize DeepSeek `mute_until` values (Unix seconds, or already milliseconds) to epoch ms. */
export function normalizeMuteUntilMs(value: unknown): number | undefined {
  let n: number | undefined;
  if (typeof value === 'number' && Number.isFinite(value)) n = value;
  else if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) n = parsed;
  }
  if (n === undefined || n <= 0) return undefined;
  return n > 1e12 ? Math.trunc(n) : Math.round(n * 1000);
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Extract mute state from the payload shapes DeepSeek uses:
 * - `{ mute: { mute_until, msg } | null, quotas: [...] }` (`chat/status`, `user.chat`, completion errors)
 * - legacy `{ is_muted: 1, mute_until, msg }`
 * - `{ chat: {...} }` wrappers
 *
 * With `assumeMuted`, payloads such as `{ mute_until, msg }` delivered under an
 * explicit "muted" error code are treated as muted even without the flag.
 */
export function parseMuteState(value: unknown, options: { assumeMuted?: boolean } = {}): DeepSeekMuteState | null {
  const obj = asRecord(value);
  if (!obj) return options.assumeMuted ? { isMuted: true } : null;

  if ('chat' in obj && asRecord(obj.chat)) {
    const nested = parseMuteState(obj.chat, options);
    if (nested) return nested;
  }

  if ('mute' in obj) {
    const mute = asRecord(obj.mute);
    if (mute) {
      return {
        isMuted: true,
        muteUntil: normalizeMuteUntilMs(mute.mute_until ?? mute.muteUntil),
        message: textOrNull(mute.msg ?? mute.message),
      };
    }
  }

  if ('is_muted' in obj) {
    const flag = obj.is_muted;
    const muted =
      flag === true ||
      (typeof flag === 'number' && flag !== 0) ||
      (typeof flag === 'string' && flag !== '' && flag !== '0' && flag.toLowerCase() !== 'false');
    if (muted) {
      return {
        isMuted: true,
        muteUntil: normalizeMuteUntilMs(obj.mute_until ?? obj.muteUntil),
        message: textOrNull(obj.msg ?? obj.message),
      };
    }
  }

  if (options.assumeMuted) {
    return {
      isMuted: true,
      muteUntil: normalizeMuteUntilMs(obj.mute_until ?? obj.muteUntil),
      message: textOrNull(obj.msg ?? obj.message),
    };
  }

  if ('mute' in obj || 'is_muted' in obj) return { isMuted: false };
  return null;
}

/** Whether a parsed mute state still restricts the account at `now` (epoch ms). */
export function isMuteStateActive(state: DeepSeekMuteState | null | undefined, now = Date.now()): boolean {
  if (!state?.isMuted) return false;
  if (typeof state.muteUntil === 'number') return state.muteUntil > now;
  return true;
}

/** True when a message/code indicates DeepSeek muted the account. */
export function isMuteText(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\b(user|account|you)\s+(is|are)\s+muted\b|\bmuted\s+until\b|USER_IS_MUTED/i.test(text);
}

/**
 * Raised when DeepSeek answers with biz code 40303 / CHALLENGE_REQUIRED and
 * asks for an hCaptcha (or shumei) verification before continuing.
 *
 * This is a risk-control check tied to the user's account/network, not an
 * expired token. The user can clear it in a normal browser by opening
 * chat.deepseek.com, sending any message and completing the captcha there;
 * afterwards bridge requests work again for a while.
 */
export class DeepSeekChallengeError extends DeepSeekError {
  provider?: string;
  challengeId?: string;
  rqdata?: string;
  constructor(
    message: string,
    init: { status?: number; code?: number; bizCode?: number; details?: unknown; provider?: string; challengeId?: string; rqdata?: string } = {},
  ) {
    super(message, init);
    this.name = 'DeepSeekChallengeError';
    this.provider = init.provider;
    this.challengeId = init.challengeId;
    this.rqdata = init.rqdata;
  }
}

export function isChallengeError(error: unknown): boolean {
  if (error instanceof DeepSeekChallengeError) return true;
  if (error instanceof DeepSeekError && error.code === 40303) return true;
  return false;
}

export class DeepSeekAbortError extends Error {
  constructor(message = 'The operation was aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof DeepSeekAbortError ||
    (typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError')
  );
}

/** True when an error means the imported token is missing/expired/invalid. */
export function isAuthError(error: unknown): boolean {
  if (error instanceof DeepSeekAuthError) return true;
  if (error instanceof DeepSeekError) {
    if (error.code === 40003) return true;
    if (typeof error.message === 'string' && /INVALID_TOKEN|UNAUTHORIZED|not logged in|signed out/i.test(error.message)) {
      return true;
    }
  }
  return false;
}
