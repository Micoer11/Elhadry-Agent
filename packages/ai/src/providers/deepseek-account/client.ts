import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { httpRequest, readStreamText } from './http.js';
import { SseParser, type SseMessage } from './sse.js';
import {
  DeltaReducer,
  extractReferences,
  extractTextFromFragments,
  extractThinkingFromFragments,
} from './delta.js';
import { encodePowHeader, solvePow, type PowChallenge, type PowPayload } from './pow/index.js';
import {
  buildMultipartFileBody,
  describeFileStatus,
  describeUploadError,
  guessContentType,
  isFileParseFinished,
  isFileReady,
  normalizeFileInfo,
} from './files.js';
import {
  DeepSeekAbortError,
  DeepSeekApiError,
  DeepSeekAuthError,
  DeepSeekChallengeError,
  DeepSeekError,
  DeepSeekMutedError,
  isAbortError,
  isMuteText,
  normalizeMuteUntilMs,
  parseMuteState,
} from './errors.js';
import { sharedPacer } from './pacing.js';
import type {
  ApiEnvelope,
  ChatCompletionOptions,
  ChatMessage,
  ChatSession,
  ChatStatus,
  CheckDeviceData,
  CompletionResult,
  CurrentUser,
  DeepSeekConfig,
  DeepSeekFileInfo,
  DeepSeekStreamEvent,
  HistoryResponse,
  ModelConfig,
  SessionListPage,
  StoredSession,
  UploadFileInput,
  UploadFileOptions,
  WaitForFilesOptions,
} from './types.js';

const DEFAULT_BASE_URL = 'https://chat.deepseek.com';
const DEFAULT_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
const POW_TARGET_PATH = '/api/v0/chat/completion';
const UPLOAD_TARGET_PATH = '/api/v0/file/upload_file';

type HifKind = 'leim' | 'dliq';
const HIF_ENDPOINTS: Record<HifKind, string> = {
  leim: 'https://hif-leim.deepseek.com/query',
  dliq: 'https://hif-dliq.deepseek.com/query',
};
const HIF_DEFAULT_TTL_SECONDS = 600;
interface HifCacheEntry {
  value: string;
  expiresAt: number;
}
const hifCache = new Map<HifKind, HifCacheEntry>();
const hifPending = new Map<HifKind, Promise<string | null>>();

/**
 * Normalize a Shumei device id to the format the web client sends:
 * `B` + the `.thumbcache_*` base64 value (as returned by SMSdk.getDeviceId()).
 * Timestamps such as localStorage `smidV2` are not device ids and return null.
 */
export function normalizeShumeiDeviceId(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let value = input.trim();
  if (!value) return null;
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') value = parsed.trim();
      else return null;
    } catch {
      value = value.slice(1, -1).trim();
    }
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  // Shumei base64 values are a multiple of 4 chars; SMSdk prefixes them with "B".
  if (value.startsWith('B') && value.length >= 80 && value.length % 4 === 1) return value;
  if (value.length < 64) return null;
  return `B${value}`;
}

/**
 * Extract the Shumei device id from the `.thumbcache_*` cookie value when the
 * SDK getter was unavailable (cookie values are URL-encoded in the Cookie header).
 */
export function extractShumeiDeviceIdFromCookies(cookies?: string | null): string | null {
  if (typeof cookies !== 'string' || !cookies) return null;
  for (const part of cookies.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!/thumbcache/i.test(name)) continue;
    let value = part.slice(eq + 1).trim();
    if (!value) continue;
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the raw value when it is not valid percent-encoding.
    }
    const normalized = normalizeShumeiDeviceId(value);
    if (normalized) return normalized;
  }
  return null;
}

function normalizeHifValue(input: string): string {
  let value = input.trim();
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') value = parsed.trim();
    } catch {
      value = value.replace(/^"|"$/g, '').trim();
    }
  }
  return value;
}

function browserClientHints(userAgent: string): Record<string, string> {
  const chrome = /Chrome\/(\d+)/.exec(userAgent)?.[1] ?? '152';
  const platform = /Windows/i.test(userAgent)
    ? '"Windows"'
    : /Macintosh|Mac OS X/i.test(userAgent)
      ? '"macOS"'
      : /Android/i.test(userAgent)
        ? '"Android"'
        : /Linux/i.test(userAgent)
          ? '"Linux"'
          : '"Windows"';
  return {
    'sec-ch-ua': `"Google Chrome";v="${chrome}", "Not/A)Brand";v="8", "Chromium";v="${chrome}"`,
    'sec-ch-ua-mobile': /Mobile|Android|iPhone/i.test(userAgent) ? '?1' : '?0',
    'sec-ch-ua-platform': platform,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
  };
}

/**
 * Fetch (and cache) the short-lived `x-hif-leim` / `x-hif-dliq` anti-bot
 * tokens the chat.deepseek.com web client attaches to its API requests.
 * The endpoints are unauthenticated and return `x-hif-ttl` (default 600s).
 */
async function fetchHifToken(kind: HifKind, userAgent: string, locale: string): Promise<string | null> {
  const cached = hifCache.get(kind);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const pending = hifPending.get(kind);
  if (pending) return pending;
  const task = (async () => {
    try {
      const response = await httpRequest(HIF_ENDPOINTS[kind], {
        method: 'GET',
        headers: {
          accept: '*/*',
          'accept-language': locale.toLowerCase().startsWith('zh') ? 'zh-CN,zh;q=0.9' : 'en-US,en;q=0.9',
          origin: DEFAULT_BASE_URL,
          referer: `${DEFAULT_BASE_URL}/`,
          'user-agent': userAgent,
          ...browserClientHints(userAgent),
          'sec-fetch-site': 'same-site',
          priority: 'u=1, i',
        },
        timeoutMs: 3000,
      });
      const text = await readStreamText(response.stream);
      if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
      const parsed = JSON.parse(text) as any;
      if (parsed?.data?.biz_code !== 0) throw new Error('DeepSeek biz error');
      const value = normalizeHifValue(String(parsed?.data?.biz_data?.value ?? ''));
      if (!value) throw new Error('Empty HIF token');
      const ttlHeader = headerString(response.headers['x-hif-ttl']);
      const ttlRaw = Number.parseInt(ttlHeader || String(HIF_DEFAULT_TTL_SECONDS), 10);
      const ttl = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.min(ttlRaw, 3600) : HIF_DEFAULT_TTL_SECONDS;
      const refreshAfter = Math.max(30, ttl - 60);
      hifCache.set(kind, { value, expiresAt: Date.now() + refreshAfter * 1000 });
      return value;
    } catch {
      if (cached?.value) {
        // Keep using the last known token but back off briefly before retrying.
        hifCache.set(kind, { value: cached.value, expiresAt: Date.now() + 30_000 });
        return cached.value;
      }
      return null;
    } finally {
      hifPending.delete(kind);
    }
  })();
  hifPending.set(kind, task);
  return task;
}

export class DeepSeekAuthMissingError extends DeepSeekAuthError {
  constructor() {
    super('No DeepSeek session token configured. Import a session token from chat.deepseek.com first.');
    this.name = 'DeepSeekAuthMissingError';
    this.code = 40003;
  }
}

export interface PreparedPow {
  targetPath: string;
  header: string;
  payload: PowPayload;
  durationMs: number;
  challenge: PowChallenge;
  createdAt: number;
  expiresAt: number;
}

interface ApiCallOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  json?: unknown;
  /** Raw request body (for multipart uploads). Takes precedence over nothing; do not combine with `json`. */
  body?: string | Buffer;
  headers?: Record<string, string>;
  /** Overrides the default `referer` header (e.g. the chat session URL). */
  referer?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface ApiCallResult<T> {
  data: T;
  envelope: ApiEnvelope<T>;
  traceId?: string;
  status: number;
}

interface CheckDeviceMeta {
  rotatePresent?: boolean;
  status?: number;
  code?: number;
  bizCode?: number;
  traceId?: string;
  durationMs?: number;
}

export interface CheckDeviceResult extends CheckDeviceMeta {
  rotated: boolean;
  token: string;
}

/** Secret-free token fingerprint used in diagnostics; matches the SHA-256 prefix stored by the app. */
export function tokenFingerprint(token: string | null | undefined): string {
  if (!token) return 'none';
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}

/** Attach the request path and trace id to a typed DeepSeek error without touching its message. */
function tagApiError<T>(error: T, endpoint: string, traceId?: string): T {
  if (error instanceof DeepSeekError) {
    if (!error.endpoint) error.endpoint = endpoint;
    if (!error.traceId && traceId) error.traceId = traceId;
  }
  return error;
}

/**
 * DeepSeek Web Bridge client.
 *
 * Uses the same private web API as chat.deepseek.com with the user's own web
 * session token. No password is ever handled by this library.
 */
export class DeepSeekClient {
  /** Current web token. DeepSeek rotates it server-side; `checkDevice` replaces it in place. */
  token: string;
  readonly baseUrl: string;
  readonly deviceId: string;
  readonly did: string;
  readonly shumeiDeviceId: string | null;
  /** Short-lived `x-settings-token` JWT; refreshed automatically from response headers. */
  settingsJwt: string | null;
  readonly cookies?: string;
  readonly locale: string;
  readonly clientVersion: string;
  readonly timezoneOffsetSeconds: number;
  readonly userAgent: string;
  /**
   * Optional callback invoked when the bridge receives refreshed rotating
   * tokens (currently the `x-settings-token` JWT). The server uses it to
   * persist them back into `.local/session.json`.
   */
  onSessionUpdate?: (patch: Partial<StoredSession>) => void;

  constructor(config: DeepSeekConfig) {
    const token = normalizeToken(config?.token);
    if (!token) throw new DeepSeekAuthMissingError();

    this.token = token;
    this.baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.deviceId = config.deviceId?.trim() || randomUUID();
    this.did = config.did?.trim() || randomUUID();
    this.cookies = config.cookies || undefined;
    this.shumeiDeviceId =
      normalizeShumeiDeviceId(config.shumeiDeviceId) ?? extractShumeiDeviceIdFromCookies(this.cookies);
    this.settingsJwt = config.settingsJwt || null;
    this.locale = config.locale || 'en_US';
    this.clientVersion = config.clientVersion || '2.10.2';
    this.timezoneOffsetSeconds =
      typeof config.timezoneOffsetSeconds === 'number'
        ? config.timezoneOffsetSeconds
        : -new Date().getTimezoneOffset() * 60;
    this.userAgent = config.userAgent || DEFAULT_CHROME_UA;
  }

  /** Serializable config (includes the token; keep it private). */
  getConfig(): StoredSession {
    return {
      token: this.token,
      deviceId: this.deviceId,
      did: this.did,
      shumeiDeviceId: this.shumeiDeviceId,
      settingsJwt: this.settingsJwt,
      cookies: this.cookies,
      baseUrl: this.baseUrl,
      locale: this.locale,
      clientVersion: this.clientVersion,
      timezoneOffsetSeconds: this.timezoneOffsetSeconds,
      userAgent: this.userAgent,
    };
  }

  getTokenPreview(): string {
    const t = this.token;
    if (t.length <= 10) return 'â€¢â€¢â€¢â€¢â€¢â€¢';
    return `${t.slice(0, 4)}â€¦${t.slice(-4)}`;
  }

  // -------------------------------------------------------------------------
  // Low-level HTTP
  // -------------------------------------------------------------------------

  private async hifHeaders(): Promise<Record<string, string>> {
    const [leim, dliq] = await Promise.all([
      fetchHifToken('leim', this.userAgent, this.locale),
      fetchHifToken('dliq', this.userAgent, this.locale),
    ]);
    const headers: Record<string, string> = {};
    if (leim) headers['x-hif-leim'] = leim;
    if (dliq) headers['x-hif-dliq'] = dliq;
    return headers;
  }

  private sessionReferer(sessionId: string): string {
    return `${this.baseUrl}/a/chat/s/${encodeURIComponent(sessionId)}`;
  }

  private buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
      ...browserClientHints(this.userAgent),
      authorization: `Bearer ${this.token}`,
      accept: '*/*',
      'accept-language': this.locale.toLowerCase().startsWith('zh') ? 'zh-CN,zh;q=0.9' : 'en-US,en;q=0.9',
      'user-agent': this.userAgent,
      origin: this.baseUrl,
      referer: `${this.baseUrl}/`,
      'x-client-bundle-id': 'com.deepseek.chat',
      'x-client-locale': this.locale,
      'x-client-platform': 'web',
      'x-client-timezone-offset': String(this.timezoneOffsetSeconds),
      'x-client-version': this.clientVersion,
      'x-device-id': this.deviceId,
      'x-device-model': '',
      priority: 'u=1, i',
    };
    if (this.cookies) headers.cookie = this.cookies;
    return { ...headers, ...extra };
  }

  private buildUrl(path: string, query?: ApiCallOptions['query']): string {
    const url = new URL(path.startsWith('http') ? path : this.baseUrl + path);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private async callApi<T>(path: string, options: ApiCallOptions = {}): Promise<ApiCallResult<T>> {
    const { method = 'GET', query, json, body, headers = {}, signal, timeoutMs = 30_000, referer } = options;
    if (!this.token) throw new DeepSeekAuthMissingError();

    const isSettingsCall = path.startsWith('/api/v0/client/settings');
    const hif = await this.hifHeaders();
    const requestHeaders = this.buildHeaders({
      ...hif,
      ...(isSettingsCall && this.settingsJwt ? { 'x-settings-token': this.settingsJwt } : {}),
      ...(referer ? { referer } : {}),
      ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    });

    let response;
    try {
      response = await httpRequest(this.buildUrl(path, query), {
        method,
        headers: requestHeaders,
        body: json !== undefined ? JSON.stringify(json) : body,
        signal,
        timeoutMs,
      });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw toAbortError(error, signal);
      throw error;
    }

    const text = await readStreamText(response.stream);
    if (response.status === 429) sharedPacer.noteRateLimited();
    const traceId = headerString(response.headers['x-ds-trace-id']);
    const wafAction = headerString(response.headers['x-amzn-waf-action']);
    let parsed: ApiEnvelope<T> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as ApiEnvelope<T>) : null;
    } catch {
      parsed = null;
    }

    if (!parsed) {
      try {
      // CloudFront / AWS WAF can answer with HTTP 202 + x-amzn-waf-action: challenge
      // (or 405 + captcha). The bridge never solves these automatically; surface a
      // typed challenge error so the caller can ask the user to finish it in a browser.
      if (wafAction === 'challenge' || wafAction === 'captcha') {
        throw new DeepSeekChallengeError(
          'DeepSeek/CloudFront blocked this request with a browser challenge (AWS WAF). ' +
            'Open https://chat.deepseek.com in a browser (or use `ds-bridge login` / the GUI browser login) ' +
            'and complete the challenge there, then retry. The bridge does not bypass challenges automatically.',
          {
            status: response.status,
            code: 40303,
            provider: 'aws_waf',
            details: { action: wafAction, body: text.slice(0, 500) },
          },
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new DeepSeekAuthError(`DeepSeek rejected the session (HTTP ${response.status})`, {
          status: response.status,
          code: 40003,
          details: text.slice(0, 500),
        });
      }
      if (response.status < 200 || response.status >= 300) {
        throw new DeepSeekApiError(`DeepSeek returned HTTP ${response.status}`, {
          status: response.status,
          details: text.slice(0, 500),
        });
      }
      throw new DeepSeekApiError('DeepSeek returned a non-JSON response', {
        status: response.status,
        details: text.slice(0, 500),
      });
      } catch (error) {
        throw tagApiError(error, path, traceId);
      }
    }

    try {
      throwIfEnvelopeError(parsed, response.status, traceId);
    } catch (error) {
      throw tagApiError(error, path, traceId);
    }

    // DeepSeek rotates the short-lived settings JWT via the x-settings-token
    // response header. Keep it fresh and notify the persistence layer.
    if (isSettingsCall) {
      const fresh = headerString(response.headers['x-settings-token']);
      if (fresh && fresh !== this.settingsJwt) {
        this.settingsJwt = fresh;
        try {
          this.onSessionUpdate?.({ settingsJwt: fresh });
        } catch {
          // Persistence failures must never break an API call.
        }
      }
    }

    const bizData = parsed.data?.biz_data as T;
    return { data: bizData, envelope: parsed as ApiEnvelope<T>, traceId, status: response.status };
  }

  // -------------------------------------------------------------------------
  // Account / settings
  // -------------------------------------------------------------------------

  /** Fetch the signed-in account profile. Also validates the token. */
  async getCurrentUser(signal?: AbortSignal): Promise<CurrentUser> {
    const { data } = await this.callApi<CurrentUser>('/api/v0/users/current', { signal });
    if (!data) throw new DeepSeekApiError('DeepSeek returned an empty user profile');
    return data;
  }

  /** Lightweight auth/status check: GET /api/v0/chat/status. */
  async getStatus(signal?: AbortSignal): Promise<ChatStatus> {
    const { data } = await this.callApi<ChatStatus>('/api/v0/chat/status', { signal });
    return data ?? {};
  }

  /**
   * Report the stable device identity to DeepSeek and pick up a replacement
   * web token when the server rotated the session.
   *
   * DeepSeek rotates `userToken` server-side and only hands the replacement to
   * the web client through this endpoint (`data.rotate`, either a token string
   * or `{ token }`). Without calling it the old token keeps returning 40003
   * "signed out" after a while even though the account is still signed in.
   */
  async checkDevice(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<CheckDeviceResult> {
    const startedAt = Date.now();
    const { data, envelope, traceId, status } = await this.callApi<CheckDeviceData>('/api/v0/users/auth_token/check_device', {
      method: 'POST',
      json: { device_id: this.deviceId, device_model: '' },
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 15_000,
    });
    const rotated = extractRotateToken(data?.rotate);
    // Secret-free metadata for diagnostics: never log `rotate` itself, only whether it was present.
    const meta: CheckDeviceMeta = {
      rotatePresent: data?.rotate !== undefined && data?.rotate !== null && data?.rotate !== '',
      status,
      code: envelope.code,
      bizCode: (envelope.data as { biz_code?: number } | undefined)?.biz_code,
      traceId,
      durationMs: Date.now() - startedAt,
    };
    if (rotated && rotated !== this.token) {
      this.token = rotated;
      try {
        this.onSessionUpdate?.({ token: rotated });
      } catch {
        // Persistence failures must never break an API call.
      }
      return { rotated: true, token: rotated, ...meta };
    }
    return { rotated: false, token: this.token, ...meta };
  }

  async getClientSettings(scope: 'main' | 'model' | 'web_upgrade' | 'provider' | 'banner' | string, signal?: AbortSignal): Promise<any> {
    const { data } = await this.callApi<any>('/api/v0/client/settings', {
      query: { did: this.did, scope },
      signal,
    });
    return data;
  }

  /** Enabled + disabled model configs advertised by the web client. */
  async getModels(signal?: AbortSignal): Promise<{
    models: ModelConfig[];
    enabledModels: ModelConfig[];
    defaultModelType: string;
  }> {
    const data = await this.getClientSettings('model', signal);
    const rawModels = data?.settings?.model_configs?.value;
    const models: ModelConfig[] = Array.isArray(rawModels) ? rawModels : [];
    const enabledModels = models.filter((m) => m.enabled !== false);
    const defaultModel =
      enabledModels.find((m) => m.is_default)?.model_type ?? enabledModels[0]?.model_type ?? 'default';
    return { models, enabledModels, defaultModelType: defaultModel };
  }

  // -------------------------------------------------------------------------
  // Chat session management
  // -------------------------------------------------------------------------

  /** Create a new empty chat session. */
  async createSession(signal?: AbortSignal): Promise<ChatSession> {
    return sharedPacer.sessionSlot(signal, async () => {
      const { data } = await this.callApi<{ chat_session: ChatSession }>('/api/v0/chat_session/create', {
        method: 'POST',
        json: {},
        signal,
      });
      if (!data?.chat_session) throw new DeepSeekApiError('DeepSeek did not return the created session');
      return data.chat_session;
    });
  }

  /** Fetch one page of chat sessions (pinned or regular, newer or older than a cursor). */
  async listSessions(
    options: {
      pinned?: boolean;
      count?: number;
      updatedAt?: number | null;
      mode?: 'lte' | 'gte';
      signal?: AbortSignal;
    } = {},
  ): Promise<SessionListPage> {
    const { pinned = false, count, updatedAt, mode = 'lte', signal } = options;
    const prefix = mode === 'gte' ? 'gte_cursor' : 'lte_cursor';
    const query: Record<string, string | number | undefined> = {
      [`${prefix}.pinned`]: String(pinned),
    };
    if (updatedAt !== undefined && updatedAt !== null) query[`${prefix}.updated_at`] = updatedAt;
    if (count !== undefined) query.count = count;

    const { data } = await this.callApi<{ chat_sessions: ChatSession[]; has_more: boolean }>(
      '/api/v0/chat_session/fetch_page',
      { query, signal },
    );
    return {
      sessions: Array.isArray(data?.chat_sessions) ? data.chat_sessions : [],
      hasMore: Boolean(data?.has_more),
    };
  }

  /** Fetch pinned sessions first, then regular sessions. */
  async listAllSessions(options: { count?: number; signal?: AbortSignal } = {}): Promise<{
    pinned: ChatSession[];
    sessions: ChatSession[];
    all: ChatSession[];
    hasMore: boolean;
  }> {
    const { count = 50, signal } = options;
    const [pinnedPage, regularPage] = await Promise.all([
      this.listSessions({ pinned: true, count, signal }).catch((error) => {
        if (signal?.aborted) throw error;
        // Some accounts/regions do not use pinned sessions; treat failures as empty.
        return { sessions: [] as ChatSession[], hasMore: false };
      }),
      this.listSessions({ pinned: false, count, signal }),
    ]);
    const seen = new Set<string>();
    const pinned = pinnedPage.sessions.filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
    const sessions = regularPage.sessions.filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
    return {
      pinned,
      sessions,
      all: [...pinned, ...sessions],
      hasMore: pinnedPage.hasMore || regularPage.hasMore,
    };
  }

  async renameSession(sessionId: string, title: string, signal?: AbortSignal): Promise<{ title: string; updatedAt: number | null }> {
    const { data } = await this.callApi<{ title?: string; chat_session_updated_at?: number }>(
      '/api/v0/chat_session/update_title',
      { method: 'POST', json: { chat_session_id: sessionId, title }, signal },
    );
    return { title: data?.title || title, updatedAt: data?.chat_session_updated_at ?? null };
  }

  /** Delete one or more sessions. */
  async deleteSessions(sessionIds: string | string[], signal?: AbortSignal): Promise<void> {
    const ids = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
    await this.callApi<unknown>('/api/v0/chat_session/delete', {
      method: 'POST',
      json: { chat_session_ids: ids },
      signal,
    });
  }

  async deleteSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    await this.deleteSessions([sessionId], signal);
  }

  /** Delete every chat session in the account. Use with care. */
  async deleteAllSessions(signal?: AbortSignal): Promise<void> {
    await this.callApi<unknown>('/api/v0/chat_session/delete_all', {
      method: 'POST',
      json: {},
      signal,
    });
  }

  async setPinned(sessionIds: string | string[], pinned: boolean, signal?: AbortSignal): Promise<any> {
    const ids = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
    const { data } = await this.callApi<any>('/api/v0/chat_session/batch_update_pinned', {
      method: 'POST',
      json: { chat_session_ids: ids, pinned },
      signal,
    });
    return data;
  }

  /**
   * Fetch the session metadata and all messages of a chat session.
   * Returns null when the session is empty / has no history payload.
   */
  async getHistory(sessionId: string, signal?: AbortSignal): Promise<HistoryResponse | null> {
    const { data } = await this.callApi<HistoryResponse | null>('/api/v0/chat/history_messages', {
      query: { chat_session_id: sessionId },
      referer: this.sessionReferer(sessionId),
      signal,
    });
    if (!data || !data.chat_session) return null;
    return {
      ...data,
      chat_messages: Array.isArray(data.chat_messages) ? data.chat_messages : [],
    };
  }

  /**
   * Resolve the parent message id used for the next completion in a session.
   * Reads `chat_session.current_message_id` (falling back to the last assistant
   * message id), or returns null for a new/empty session.
   */
  async resolveParentMessageId(sessionId: string, signal?: AbortSignal): Promise<number | null> {
    const history = await this.getHistory(sessionId, signal);
    if (!history) return null;
    const current = history.chat_session?.current_message_id;
    if (typeof current === 'number' && Number.isFinite(current)) return current;
    const messages = history.chat_messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message && message.role === 'ASSISTANT' && typeof message.message_id === 'number') {
        return message.message_id;
      }
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message && typeof message.message_id === 'number') return message.message_id;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Proof of work
  // -------------------------------------------------------------------------

  async getPowChallenge(targetPath: string = POW_TARGET_PATH, signal?: AbortSignal): Promise<PowChallenge> {
    const { data } = await this.callApi<{ challenge: PowChallenge }>('/api/v0/chat/create_pow_challenge', {
      method: 'POST',
      json: { target_path: targetPath },
      signal,
    });
    const challenge = data?.challenge;
    if (!challenge) throw new DeepSeekApiError('DeepSeek did not return a PoW challenge');
    return {
      ...challenge,
      expire_at: Number(challenge.expire_at),
      difficulty: Number(challenge.difficulty),
      target_path: challenge.target_path || targetPath,
    };
  }

  /** Fetch a PoW challenge and solve it in a worker thread. */
  async preparePow(options: { targetPath?: string; signal?: AbortSignal } = {}): Promise<PreparedPow> {
    const targetPath = options.targetPath || POW_TARGET_PATH;
    const challenge = await this.getPowChallenge(targetPath, options.signal);
    const solution = await solvePow(challenge, { signal: options.signal, targetPath });
    const header = encodePowHeader(solution.payload);
    const createdAt = Date.now();
    const expiresAt = Number(challenge.expire_at) || createdAt + 300_000;
    return {
      targetPath,
      header,
      payload: solution.payload,
      durationMs: solution.durationMs,
      challenge,
      createdAt,
      expiresAt,
    };
  }

  // -------------------------------------------------------------------------
  // Streaming chat
  // -------------------------------------------------------------------------

  /**
   * Send a prompt in a chat session and stream the response.
   *
   * The session must already exist (use createSession() first). When
   * `parentMessageId` is omitted, the current leaf message id is resolved from
   * history automatically. Returns the reconstructed assistant message once
   * the stream ends.
   */
  async chatCompletion(
    sessionId: string,
    prompt: string,
    options: ChatCompletionOptions = {},
  ): Promise<CompletionResult> {
    if (typeof prompt !== 'string' || prompt.length === 0) {
      throw new DeepSeekApiError('Prompt must be a non-empty string');
    }

    let parentMessageId: number | null;
    if (options.parentMessageId !== undefined) {
      parentMessageId = options.parentMessageId;
    } else {
      parentMessageId = await this.resolveParentMessageId(sessionId, options.signal);
    }

    const payload: Record<string, unknown> = {
      chat_session_id: sessionId,
      parent_message_id: parentMessageId,
      // The web client sends null for its default model and a concrete model_type otherwise.
      model_type: options.modelType && options.modelType !== 'default' ? options.modelType : null,
      prompt,
      ref_file_ids: options.refFileIds ?? [],
      thinking_enabled: Boolean(options.thinking),
      search_enabled: Boolean(options.search),
      action: options.action ?? null,
      preempt: options.preempt ?? false,
      shumei_device_id:
        options.shumeiDeviceId !== undefined
          ? normalizeShumeiDeviceId(options.shumeiDeviceId)
          : this.shumeiDeviceId,
    };
    if (options.source !== undefined) payload.source = options.source;

    let powHeader = options.powResponse;
    let powDurationMs: number | undefined;
    if (!powHeader) {
      const pow = await this.preparePow({ targetPath: POW_TARGET_PATH, signal: options.signal });
      powHeader = pow.header;
      powDurationMs = pow.durationMs;
    }

    return this.streamRequest({
      apiPath: '/api/v0/chat/completion',
      payload,
      powHeader,
      powDurationMs,
      sessionId,
      signal: options.signal,
      onEvent: options.onEvent,
    });
  }

  /**
   * Regenerate an assistant message. `childMessageId` is the assistant message
   * to regenerate (the web UI's "Regenerate" action).
   */
  async regenerate(
    sessionId: string,
    childMessageId: number,
    options: ChatCompletionOptions & { userOptions?: Record<string, unknown> | null } = {},
  ): Promise<CompletionResult> {
    const pow = await this.preparePow({ targetPath: POW_TARGET_PATH, signal: options.signal });
    return this.streamRequest({
      apiPath: '/api/v0/chat/regenerate',
      payload: {
        chat_session_id: sessionId,
        child_message_id: childMessageId,
        search_enabled: Boolean(options.search),
        thinking_enabled: Boolean(options.thinking),
        user_options: options.userOptions ?? null,
      },
      powHeader: options.powResponse ?? pow.header,
      powDurationMs: pow.durationMs,
      sessionId,
      signal: options.signal,
      onEvent: options.onEvent,
    });
  }

  /**
   * Edit a user message and regenerate the answer from that point.
   * `messageId` is the USER message id being edited.
   */
  async editMessage(
    sessionId: string,
    messageId: number,
    prompt: string,
    options: ChatCompletionOptions = {},
  ): Promise<CompletionResult> {
    const pow = await this.preparePow({ targetPath: POW_TARGET_PATH, signal: options.signal });
    return this.streamRequest({
      apiPath: '/api/v0/chat/edit_message',
      payload: {
        chat_session_id: sessionId,
        message_id: messageId,
        ref_file_ids: options.refFileIds ?? [],
        prompt,
        search_enabled: Boolean(options.search),
        thinking_enabled: Boolean(options.thinking),
        action: options.action ?? null,
      },
      powHeader: options.powResponse ?? pow.header,
      powDurationMs: pow.durationMs,
      sessionId,
      signal: options.signal,
      onEvent: options.onEvent,
    });
  }

  /**
   * Continue generating from an incomplete assistant message.
   * `messageId` is the assistant message id to continue.
   */
  async continueChat(
    sessionId: string,
    messageId: number,
    options: { fallbackToResume?: boolean; signal?: AbortSignal; onEvent?: (event: DeepSeekStreamEvent) => void } = {},
  ): Promise<CompletionResult> {
    return this.streamRequest({
      apiPath: '/api/v0/chat/continue',
      payload: {
        chat_session_id: sessionId,
        message_id: messageId,
        fallback_to_resume: options.fallbackToResume ?? true,
      },
      powHeader: undefined,
      sessionId,
      signal: options.signal,
      onEvent: options.onEvent,
    });
  }

  /** Resume an in-progress stream for an assistant message. */
  async resumeStream(
    sessionId: string,
    messageId: number,
    options: { signal?: AbortSignal; onEvent?: (event: DeepSeekStreamEvent) => void } = {},
  ): Promise<CompletionResult> {
    return this.streamRequest({
      apiPath: '/api/v0/chat/resume_stream',
      payload: { chat_session_id: sessionId, message_id: messageId },
      powHeader: undefined,
      sessionId,
      signal: options.signal,
      onEvent: options.onEvent,
    });
  }

  /** Ask DeepSeek to stop generating an assistant message. */
  async stopStream(sessionId: string, messageId: number, signal?: AbortSignal): Promise<void> {
    await this.callApi<unknown>('/api/v0/chat/stop_stream', {
      method: 'POST',
      json: { chat_session_id: sessionId, message_id: messageId },
      signal,
      timeoutMs: 15_000,
    });
  }

  // -------------------------------------------------------------------------
  // File uploads / parsing / forking
  // -------------------------------------------------------------------------

  /**
   * Upload one file to DeepSeek (POST /api/v0/file/upload_file).
   *
   * Accepts a local file path or an in-memory `{data, fileName, contentType?}`
   * object so agents/tools can upload generated content without touching disk.
   * Solves the upload_file PoW challenge automatically and maps known upload
   * error codes to readable errors with `uploadError`, `retryable` and
   * `serverBusy` fields.
   */
  async uploadFile(input: UploadFileInput, options: UploadFileOptions = {}): Promise<DeepSeekFileInfo> {
    const payload = resolveUploadPayload(input, options);
    if (!payload.fileName) {
      throw wrapUploadError(
        new DeepSeekApiError('File name is empty.', { bizCode: 1 }),
      );
    }
    if (typeof options.maxFileSizeBytes === 'number' && payload.data.length > options.maxFileSizeBytes) {
      throw wrapUploadError(
        new DeepSeekApiError(`File is larger than the ${options.maxFileSizeBytes} byte limit.`, { bizCode: 3 }),
      );
    }

    const modelType = options.modelType || 'default';
    let powHeader = options.powResponse;
    if (!powHeader) {
      const pow = await this.preparePow({ targetPath: UPLOAD_TARGET_PATH, signal: options.signal });
      powHeader = pow.header;
    }
    const multipart = buildMultipartFileBody(payload.fileName, payload.data, payload.contentType);

    try {
      const { data } = await this.callApi<any>('/api/v0/file/upload_file', {
        method: 'POST',
        body: multipart.body,
        headers: {
          'content-type': multipart.contentType,
          'x-thinking-enabled': options.thinking ? '1' : '0',
          'x-model-type': modelType,
          'x-file-size': String(payload.data.length),
          'x-ds-pow-response': powHeader,
        },
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 180_000,
      });
      if (!data || typeof data !== 'object') {
        throw new DeepSeekApiError('DeepSeek did not return the uploaded file info');
      }
      return normalizeFileInfo(data);
    } catch (error) {
      throw wrapUploadError(error);
    }
  }

  /** Upload several files sequentially (upload concurrency is rate-limited by DeepSeek). */
  async uploadFiles(inputs: UploadFileInput[], options: UploadFileOptions = {}): Promise<DeepSeekFileInfo[]> {
    const result: DeepSeekFileInfo[] = [];
    for (const input of inputs) {
      result.push(await this.uploadFile(input, options));
    }
    return result;
  }

  /** Fetch current parse state for one or more files: GET /api/v0/file/fetch_files. */
  async fetchFiles(fileIds: string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<DeepSeekFileInfo[]> {
    const ids = Array.from(new Set((fileIds || []).map((id) => String(id)).filter(Boolean)));
    if (ids.length === 0) return [];
    const { data } = await this.callApi<{ files?: unknown[] }>('/api/v0/file/fetch_files', {
      query: { file_ids: ids.join(',') },
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 30_000,
    });
    const files = Array.isArray(data?.files) ? data!.files : [];
    return files.map(normalizeFileInfo);
  }

  /**
   * Poll `fetch_files` until every requested file reaches a finished parse
   * status (SUCCESS / FAILED / CONTENT_FILTER / ...). Returns files in the
   * order of `fileIds`. Throws on timeout or abort.
   *
   * Note: finished does not necessarily mean usable; check `isFileReady(file)`
   * (status === "SUCCESS" and auditResult !== "reject").
   */
  async waitForFiles(fileIds: string[], options: WaitForFilesOptions = {}): Promise<DeepSeekFileInfo[]> {
    const ids = Array.from(new Set((fileIds || []).map((id) => String(id)).filter(Boolean)));
    if (ids.length === 0) return [];
    const pollMs = Math.max(50, options.pollMs ?? 3000);
    const timeoutMs = Math.max(0, options.timeoutMs ?? 180_000);
    const startedAt = Date.now();
    const known = new Map<string, DeepSeekFileInfo>();
    let pending = [...ids];

    while (pending.length > 0) {
      if (options.signal?.aborted) throw toAbortError(options.signal.reason, options.signal);
      const fetched = await this.fetchFiles(pending, { signal: options.signal });
      for (const file of fetched) {
        if (file.id) known.set(file.id, file);
      }
      if (options.onPoll) {
        options.onPoll(ids.map((id) => known.get(id)).filter((f): f is DeepSeekFileInfo => Boolean(f)));
      }
      pending = pending.filter((id) => {
        const file = known.get(id);
        return !file || !isFileParseFinished(file.status);
      });
      if (pending.length === 0) break;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) {
        const error = new DeepSeekApiError(
          `Timed out after ${timeoutMs}ms waiting for file parsing: ${pending.join(', ')}`,
          { details: { pending, files: [...known.values()] } },
        );
        (error as any).files = [...known.values()];
        (error as any).pendingFileIds = pending;
        throw error;
      }
      await sleepAbortable(Math.min(pollMs, timeoutMs - elapsed), options.signal);
    }

    return ids.map((id) => known.get(id)).filter((f): f is DeepSeekFileInfo => Boolean(f));
  }

  /** Convenience alias for waiting on a single file. */
  async waitForFile(fileId: string, options: WaitForFilesOptions = {}): Promise<DeepSeekFileInfo> {
    const files = await this.waitForFiles([fileId], options);
    if (!files[0]) throw new DeepSeekApiError(`DeepSeek did not return file ${fileId}`);
    return files[0];
  }

  /**
   * Upload one or more files and wait until DeepSeek finishes parsing them.
   * Throws when any file finishes in an error state unless `allowFailed` is set.
   */
  async uploadAndWait(
    inputs: UploadFileInput | UploadFileInput[],
    options: UploadFileOptions & WaitForFilesOptions & { allowFailed?: boolean } = {},
  ): Promise<DeepSeekFileInfo[]> {
    const list = Array.isArray(inputs) ? inputs : [inputs];
    if (list.length === 0) return [];
    const uploaded: DeepSeekFileInfo[] = [];
    for (const input of list) uploaded.push(await this.uploadFile(input, options));
    const finished = await this.waitForFiles(
      uploaded.map((f) => f.id),
      { pollMs: options.pollMs, timeoutMs: options.timeoutMs, signal: options.signal, onPoll: options.onPoll },
    );
    const failed = finished.filter((file) => !isFileReady(file));
    if (failed.length > 0 && !options.allowFailed) {
      const first = failed[0];
      const error = new DeepSeekApiError(
        `File "${first.fileName || first.id}" could not be used: ${describeFileStatus(first)}`,
        { code: first.errorCode ?? undefined, details: { files: finished } },
      );
      (error as any).files = finished;
      (error as any).file = first;
      throw error;
    }
    return finished;
  }

  /**
   * Ask DeepSeek to convert an uploaded file's parse task to another model
   * (POST /api/v0/file/fork_file_task). Useful when a model requires a
   * different file parsing pipeline.
   */
  async forkFileTask(
    fileId: string,
    toModelType = 'default',
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<DeepSeekFileInfo> {
    try {
      const { data } = await this.callApi<any>('/api/v0/file/fork_file_task', {
        method: 'POST',
        json: { file_id: fileId, to_model_type: toModelType },
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 30_000,
      });
      if (!data || typeof data !== 'object') {
        throw new DeepSeekApiError('DeepSeek did not return the forked file info');
      }
      return normalizeFileInfo(data);
    } catch (error) {
      if (error instanceof DeepSeekApiError && typeof error.bizCode === 'number') {
        (error as any).forkCode = error.bizCode;
        if (error.bizCode === 1) (error as any).forkError = 'TASK_NOT_FOUND';
        else if (error.bizCode === 2) (error as any).forkError = 'MODEL_KIND_SATISFIED';
        else if (error.bizCode === 3) (error as any).forkError = 'NOT_FORKABLE';
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Stream transport + protocol decoding
  // -------------------------------------------------------------------------

  private streamRequest(input: {
    apiPath: string;
    payload: Record<string, unknown>;
    powHeader?: string;
    powDurationMs?: number;
    sessionId: string;
    signal?: AbortSignal;
    onEvent?: (event: DeepSeekStreamEvent) => void;
  }): Promise<CompletionResult> {
    // One completion at a time, spaced apart, so bursts never look like a bot farm.
    return sharedPacer.completionSlot(input.signal, () =>
      this.performStreamRequest(input).catch((error) => {
        throw tagApiError(error, input.apiPath);
      }),
    );
  }

  private async performStreamRequest(input: {
    apiPath: string;
    payload: Record<string, unknown>;
    powHeader?: string;
    powDurationMs?: number;
    sessionId: string;
    signal?: AbortSignal;
    onEvent?: (event: DeepSeekStreamEvent) => void;
  }): Promise<CompletionResult> {
    const { apiPath, payload, powHeader, powDurationMs, sessionId, signal, onEvent } = input;

    const hif = await this.hifHeaders();
    const headers = this.buildHeaders({
      ...hif,
      'content-type': 'application/json',
      referer: this.sessionReferer(sessionId),
      ...(powHeader ? { 'x-ds-pow-response': powHeader } : {}),
    });

    let response;
    try {
      response = await httpRequest(this.buildUrl(apiPath), {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
        // Wait for response headers; no overall timeout for a streaming answer.
        timeoutMs: 90_000,
      });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw toAbortError(error, signal);
      throw error;
    }

    const contentType = headerString(response.headers['content-type']) || '';
    if (response.status < 200 || response.status >= 300 || !contentType.includes('text/event-stream')) {
      const text = await readStreamText(response.stream);
      if (response.status === 429) sharedPacer.noteRateLimited();
      let parsed: any = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        // handled below
      }
      if (parsed && typeof parsed === 'object') {
        const traceId = headerString(response.headers['x-ds-trace-id']);
        // Some failures arrive as a JSON envelope instead of SSE.
        if (parsed.code !== undefined) {
          try {
            throwIfEnvelopeError(parsed as ApiEnvelope<unknown>, response.status, traceId);
          } catch (error) {
            throw tagApiError(error, apiPath, traceId);
          }
        }
      }
      if (response.status === 401 || response.status === 403) {
        throw new DeepSeekAuthError(`DeepSeek rejected the stream request (HTTP ${response.status})`, {
          status: response.status,
          code: 40003,
          traceId: headerString(response.headers['x-ds-trace-id']),
          endpoint: apiPath,
          details: text.slice(0, 500),
        });
      }
      throw new DeepSeekApiError(`DeepSeek stream request failed (HTTP ${response.status})`, {
        status: response.status,
        details: text.slice(0, 800),
      });
    }

    const result: CompletionResult = {
      sessionId,
      requestMessageId: null,
      responseMessageId: null,
      modelType: null,
      messageId: null,
      parentId: null,
      status: 'WIP',
      text: '',
      thinking: '',
      fragments: [],
      references: [],
      title: null,
      tokenUsage: null,
      usageBreakdown: null,
      response: null,
      events: [],
      powDurationMs,
    };

    const reducer = new DeltaReducer();
    const parser = new SseParser();
    let previousText = '';
    let previousThinking = '';
    type HintData = { type?: string; content?: string; clearResponse?: boolean; finishReason?: string | null; clickBehavior?: string };
    const hintRef: { current: HintData | null } = { current: null };
    let streamError: unknown = null;

    const handleMessage = (message: SseMessage) => {
      let data: any;
      try {
        data = JSON.parse(message.data);
      } catch {
        result.events.push({ event: message.event ?? 'message', data: message.data });
        if (onEvent) onEvent({ type: 'unknown', event: message.event ?? 'message', data: message.data });
        return;
      }

      const eventName = message.event ?? 'delta';
      result.events.push({ event: eventName, data });

      if (message.event === null || message.event === 'delta') {
        let operations;
        try {
          operations = reducer.apply(data);
        } catch (error) {
          streamError = error;
          return;
        }
        const response = reducer.response as ChatMessage | null;
        if (response && typeof response === 'object') {
          const fragments = Array.isArray(response.fragments) ? response.fragments : [];
          const text = extractTextFromFragments(fragments);
          const thinking = extractThinkingFromFragments(fragments);
          const contentDelta = text.startsWith(previousText) ? text.slice(previousText.length) : text;
          const thinkingDelta = thinking.startsWith(previousThinking)
            ? thinking.slice(previousThinking.length)
            : thinking;
          previousText = text;
          previousThinking = thinking;

          result.response = response;
          result.fragments = fragments;
          result.text = text;
          result.thinking = thinking;
          result.references = extractReferences(fragments);
          result.status = String(response.status ?? result.status);
          result.messageId = typeof response.message_id === 'number' ? response.message_id : result.messageId;
          result.parentId = typeof response.parent_id === 'number' ? response.parent_id : result.parentId;
          result.tokenUsage =
            typeof response.accumulated_token_usage === 'number'
              ? response.accumulated_token_usage
              : result.tokenUsage;
          result.usageBreakdown = (response.usage_breakdown as any) ?? result.usageBreakdown;

          if (onEvent) {
            onEvent({
              type: 'delta',
              thinkingDelta,
              contentDelta,
              thinking,
              content: text,
              response,
              raw: { data, operations },
            });
          }
        }
        return;
      }

      switch (eventName) {
        case 'ready': {
          const ready = {
            requestMessageId: Number(data.request_message_id),
            responseMessageId: Number(data.response_message_id),
            modelType: data.model_type ?? null,
          };
          result.requestMessageId = ready.requestMessageId;
          result.responseMessageId = ready.responseMessageId;
          result.modelType = ready.modelType;
          if (onEvent) onEvent({ type: 'ready', data: ready });
          break;
        }
        case 'title': {
          const title = typeof data.content === 'string' ? data.content : '';
          result.title = title;
          if (onEvent) onEvent({ type: 'title', title });
          break;
        }
        case 'update_session': {
          const updatedAt = Number(data.updated_at) * 1000;
          if (onEvent) onEvent({ type: 'session_updated', updatedAt });
          break;
        }
        case 'update_chat_status': {
          if (onEvent) onEvent({ type: 'chat_status', data });
          break;
        }
        case 'close': {
          if (onEvent) {
            onEvent({
              type: 'close',
              clickBehavior: String(data.click_behavior ?? 'none'),
              autoResume: Boolean(data.auto_resume),
            });
          }
          break;
        }
        case 'finish': {
          if (onEvent) onEvent({ type: 'finish' });
          break;
        }
        case 'hint': {
          const hintData: HintData = {
            type: data.type,
            content: data.content,
            clearResponse: Boolean(data.clear_response),
            finishReason: data.finish_reason ?? null,
            clickBehavior: data.click_behavior,
          };
          hintRef.current = hintData;
          if (onEvent) onEvent({ type: 'hint', data: hintData });
          break;
        }
        case 'toast': {
          if (onEvent) onEvent({ type: 'toast', data });
          break;
        }
        default: {
          // update_parent_message / update_file / debug / future events
          if (onEvent) onEvent({ type: 'unknown', event: eventName, data });
          break;
        }
      }
    };

    try {
      response.stream.setEncoding('utf8');
      for await (const chunk of response.stream) {
        if (signal?.aborted) throw toAbortError(signal.reason, signal);
        for (const message of parser.feed(String(chunk))) handleMessage(message);
      }
      for (const message of parser.end()) handleMessage(message);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw toAbortError(error, signal);
      if (error instanceof DeepSeekError) throw error;
      throw new DeepSeekApiError(`DeepSeek stream interrupted: ${(error as Error)?.message ?? error}`, {
        details: error,
      });
    }

    if (streamError) {
      if (streamError instanceof DeepSeekError) throw streamError;
      throw new DeepSeekApiError(`Failed to decode DeepSeek stream: ${(streamError as Error)?.message ?? streamError}`, {
        details: streamError,
      });
    }

    const hint: HintData | null = hintRef.current;
    if (hint) {
      const message = hint.content || hint.finishReason || 'DeepSeek returned an error hint';
      const data = hint;
      result.error = { message, code: undefined };
      if (data.type === 'error' || (!result.response && message)) {
        const error = new DeepSeekApiError(message, { details: { hint: data, result } });
        (error as any).result = result;
        throw error;
      }
    }

    if (!result.response || result.messageId === null) {
      throw new DeepSeekApiError('DeepSeek stream ended without an assistant response', {
        details: { events: result.events },
      });
    }

    return result;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ResolvedUploadPayload {
  fileName: string;
  data: Buffer;
  contentType: string;
}

function resolveUploadPayload(input: UploadFileInput, options: UploadFileOptions): ResolvedUploadPayload {
  if (typeof input === 'string') {
    if (!input.trim()) throw new Error('uploadFile requires a non-empty file path');
    const resolvedPath = path.resolve(input);
    let data: Buffer;
    try {
      data = fs.readFileSync(resolvedPath);
    } catch (error: any) {
      throw new Error(`Could not read upload file "${input}": ${error?.message ?? error}`);
    }
    const fileName = options.fileName || path.basename(resolvedPath);
    return { fileName, data, contentType: options.contentType || guessContentType(fileName) };
  }
  if (!input || typeof input !== 'object' || !('data' in input)) {
    throw new TypeError('uploadFile expects a local file path or an object { data, fileName, contentType? }');
  }
  const fileName = options.fileName || input.fileName || '';
  const raw = input.data;
  const data = Buffer.isBuffer(raw)
    ? raw
    : typeof raw === 'string'
      ? Buffer.from(raw, 'utf8')
      : raw instanceof Uint8Array
        ? Buffer.from(raw)
        : (() => {
            throw new TypeError('Upload data must be a Buffer, Uint8Array, or string');
          })();
  return {
    fileName,
    data,
    contentType: options.contentType || input.contentType || guessContentType(fileName),
  };
}

/** Annotate known upload errors with readable messages and retry hints. */
function wrapUploadError(error: unknown): unknown {
  if (!(error instanceof DeepSeekApiError)) return error;
  const code = error.bizCode || error.code || 0;
  let description = describeUploadError(code, error.message);
  if (!description && error.status === 429) {
    description = {
      code: 429,
      name: 'RATE_LIMITED',
      message: 'DeepSeek is rate limiting uploads (HTTP 429). Wait a moment and retry.',
      retryable: true,
      serverBusy: true,
    };
  }
  if (!description) return error;
  const wrapped = new DeepSeekApiError(description.message, {
    status: error.status,
    code: error.code,
    bizCode: error.bizCode,
    details: error.details,
  });
  (wrapped as any).uploadError = description;
  (wrapped as any).uploadCode = description.code;
  (wrapped as any).retryable = description.retryable;
  (wrapped as any).serverBusy = description.serverBusy;
  return wrapped;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(toAbortError(signal.reason, signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(toAbortError(signal?.reason, signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function normalizeToken(input: unknown): string {
  if (typeof input !== 'string') return '';
  let token = input.trim();
  if (!token) return '';
  if (/^bearer\s+/i.test(token)) token = token.replace(/^bearer\s+/i, '').trim();
  if (token.startsWith('{')) {
    try {
      const parsed = JSON.parse(token);
      if (parsed && typeof parsed.value === 'string') token = parsed.value.trim();
      else if (parsed && typeof parsed.token === 'string') token = parsed.token.trim();
    } catch {
      // keep raw token
    }
  }
  // Strip wrapping quotes if someone pasted a JSON string literal.
  if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
    token = token.slice(1, -1).trim();
  }
  return token;
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function toAbortError(error: unknown, signal?: AbortSignal): DeepSeekAbortError {
  if (signal?.reason instanceof DeepSeekAbortError) return signal.reason;
  if (error instanceof DeepSeekAbortError) return error;
  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') return new DeepSeekAbortError(signal.reason.message);
  return new DeepSeekAbortError();
}

/**
 * Extract the replacement token from a `check_device` response. DeepSeek sends
 * `rotate` as a token string, `{ token }`, or `null` when the token stays the same.
 */
export function extractRotateToken(rotate: unknown): string | null {
  if (typeof rotate === 'string') return normalizeToken(rotate) || null;
  if (rotate && typeof rotate === 'object' && 'token' in rotate) {
    return normalizeToken((rotate as { token?: unknown }).token) || null;
  }
  return null;
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * Validate a DeepSeek API envelope and throw a typed error when needed.
 * Exported for reuse by the raw protocol console / tests.
 */
export function throwIfEnvelopeError(envelope: Partial<ApiEnvelope<unknown>>, status = 200, traceId?: string): void {
  const outerCode = typeof envelope?.code === 'number' ? envelope.code : 0;
  const outerMsg = typeof envelope?.msg === 'string' ? envelope.msg : '';
  const rawData: any = envelope?.data ?? null;
  const bizCode = rawData && typeof rawData.biz_code === 'number' ? rawData.biz_code : 0;
  const bizMsg = rawData && typeof rawData.biz_msg === 'string' ? rawData.biz_msg : '';
  const bizData = rawData && typeof rawData === 'object' ? rawData.biz_data : undefined;
  const toastContent = envelope?.toast && typeof envelope.toast.content === 'string' ? envelope.toast.content : '';
  const combinedText = [outerMsg, bizMsg, toastContent].filter(Boolean).join(' ');

  const isAuthText = /INVALID_TOKEN|UNAUTHORIZED|NOT_LOGGED_IN|signed out/i;
  const isAuth =
    status === 401 ||
    outerCode === 40003 ||
    bizCode === 40003 ||
    isAuthText.test(outerMsg) ||
    isAuthText.test(bizMsg);

  if (isAuth) {
    throw new DeepSeekAuthError(
      toastContent || outerMsg || bizMsg || 'DeepSeek session is invalid or expired. Please import a fresh token.',
      { status, code: outerCode || 40003, bizCode: bizCode || undefined, details: envelope },
    );
  }

  if (
    outerCode === 40303 ||
    /CHALLENGE_REQUIRED/i.test(outerMsg) ||
    /CHALLENGE_REQUIRED/i.test(bizMsg) ||
    /CHALLENGE_REQUIRED/i.test(toastContent)
  ) {
    const data = rawData ?? {};
    const provider = typeof data?.provider === 'string' ? data.provider : undefined;
    const challengeId = typeof data?.challenge_id === 'string' ? data.challenge_id : undefined;
    const rqdata = typeof data?.extras?.rqdata === 'string' ? data.extras.rqdata : undefined;
    const message =
      'DeepSeek requires a quick captcha check before it will answer. ' +
      'Open https://chat.deepseek.com/ in your browser, send any message there and complete the captcha, then retry here. ' +
      'The check usually stays cleared for a while.';
    throw new DeepSeekChallengeError(message, {
      status,
      code: 40303,
      bizCode: bizCode || undefined,
      provider,
      challengeId,
      rqdata,
      details: envelope,
    });
  }

  // Account-level restrictions. These are not expired sessions and retrying or
  // signing in again does not lift them.
  if (outerCode === 40012 || bizCode === 40012 || /USER_IS_BANNED|ACCOUNT_BANNED/i.test(combinedText)) {
    throw new DeepSeekMutedError(
      'DeepSeek has suspended this account (USER_IS_BANNED). Retrying or signing in again will not help; sign in with a different DeepSeek account.',
      {
        status,
        code: outerCode || 40012,
        bizCode: bizCode || undefined,
        restriction: 'banned',
        details: envelope,
      },
    );
  }
  if (/RISK_DEVICE_DETECTED/i.test(combinedText)) {
    throw new DeepSeekMutedError(
      'DeepSeek flagged this sign-in device (RISK_DEVICE_DETECTED). Wait before trying again and keep using the same DeepSeek login window.',
      {
        status,
        code: outerCode || 11,
        bizCode: bizCode || undefined,
        restriction: 'risk-device',
        details: envelope,
      },
    );
  }
  if (outerCode === 40029 || bizCode === 40029 || /IP_ACCESS_RESTRICTED/i.test(combinedText)) {
    throw new DeepSeekApiError(
      'DeepSeek restricted requests from this network (IP_ACCESS_RESTRICTED). Wait before trying again.',
      {
        status,
        code: outerCode || 40029,
        bizCode: bizCode || undefined,
        details: envelope,
      },
    );
  }

  const mutedByCode = outerCode === 5 || bizCode === 5 || outerCode === 50006 || bizCode === 50006;
  if (mutedByCode || isMuteText(combinedText)) {
    // Completion code 5 carries `{ mute_until, msg }` (or a chat-shaped object) in
    // `data.biz_data`; the global 50006 shape may put the payload in `data`.
    let muteUntil: number | undefined;
    let muteMessage: string | null = null;
    for (const candidate of [bizData, rawData, envelope]) {
      if (!candidate || typeof candidate !== 'object') continue;
      const parsed = parseMuteState(candidate, { assumeMuted: true });
      if (!parsed) continue;
      if (muteUntil === undefined && parsed.muteUntil !== undefined) muteUntil = parsed.muteUntil;
      if (!muteMessage && parsed.message) muteMessage = parsed.message;
    }
    const bizObj = (bizData && typeof bizData === 'object' ? bizData : {}) as Record<string, unknown>;
    const rawObj = (rawData && typeof rawData === 'object' ? rawData : {}) as Record<string, unknown>;
    muteUntil =
      muteUntil ??
      normalizeMuteUntilMs(bizObj.mute_until ?? bizObj.end_at) ??
      normalizeMuteUntilMs(rawObj.mute_until ?? rawObj.end_at);
    const serverText = muteMessage ?? firstNonEmpty(outerMsg, bizMsg, toastContent);
    const when =
      muteUntil !== undefined
        ? ` until ${new Date(muteUntil).toISOString().replace('T', ' ').slice(0, 16)} UTC`
        : '';
    throw new DeepSeekMutedError(
      `DeepSeek temporarily muted this account${when}.${serverText ? ` ${serverText}` : ''}`,
      {
        status,
        code: outerCode || bizCode || 50006,
        bizCode: bizCode || undefined,
        muteUntil,
        muteMessage,
        restriction: 'muted',
        details: envelope,
      },
    );
  }

  if (outerCode !== 0) {
    throw new DeepSeekApiError(outerMsg || toastContent || `DeepSeek API error (code ${outerCode})`, {
      status,
      code: outerCode,
      bizCode: bizCode || undefined,
      details: envelope,
    });
  }

  if (bizCode !== 0) {
    const message = bizMsg || toastContent || `DeepSeek business error (code ${bizCode})`;
    if (bizCode === 40003 || /INVALID_TOKEN|UNAUTHORIZED|NOT_LOGGED_IN|signed out/i.test(message)) {
      throw new DeepSeekAuthError(message, { status, code: outerCode || 40003, bizCode, details: envelope });
    }
    throw new DeepSeekApiError(message, { status, code: outerCode, bizCode, details: envelope });
  }
}
