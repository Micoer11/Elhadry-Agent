import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { DeepSeekClient, normalizeShumeiDeviceId, normalizeToken } from './client.js';
import { markDeviceReported } from './pacing.js';
import { importSessionInput } from './session-import.js';
import type { CurrentUser, StoredSession } from './types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BrowserLoginOptions {
  /** Chromium profile directory (dedicated to the bridge). Defaults to .local/login-profile. */
  profileDir?: string;
  /** Remote debugging port. A free localhost port is chosen when omitted. */
  port?: number;
  /** How long to wait for the user to finish logging in. Defaults to 10 minutes. */
  timeoutMs?: number;
  /** Explicit Chromium browser executable (chrome.exe / msedge / ...). */
  browserPath?: string;
  /** DeepSeek origin. Defaults to https://chat.deepseek.com. */
  baseUrl?: string;
  /** Login page URL. Defaults to <baseUrl>/sign_in. */
  loginUrl?: string;
  /** Delay between localStorage checks. Defaults to 1500ms. */
  pollIntervalMs?: number;
  onProgress?: (progress: BrowserLoginProgress) => void;
  signal?: AbortSignal;
}

export type BrowserLoginPhase =
  | 'starting'
  | 'waiting-for-browser'
  | 'waiting-for-login'
  | 'verifying'
  | 'success'
  | 'cancelled';

export interface BrowserLoginProgress {
  phase: BrowserLoginPhase;
  message: string;
  browserPath?: string;
  profileDir?: string;
  port?: number;
  user?: BrowserUserInfo;
}

export interface BrowserUserInfo {
  id: string;
  email?: string | null;
  mobileNumber?: string | null;
  provider?: string | null;
  [key: string]: unknown;
}

export interface BrowserLoginResult {
  session: StoredSession;
  user: CurrentUser;
  userInfo: BrowserUserInfo;
  browserPath: string;
  profileDir: string;
  port: number;
  loginUrl: string;
}

export interface BrowserPageState {
  href?: string;
  userAgent?: string;
  language?: string;
  localStorage?: Record<string, string>;
  cookie?: string;
  /** SmAntiFraud device id from `window.SMSdk.getDeviceId()` when available. */
  shumeiDeviceId?: string | null;
  error?: string;
}

export interface BrowserCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  [key: string]: unknown;
}

export interface CdpTarget {
  id?: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

export interface WebSocketLike {
  readyState?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export class BrowserLoginError extends Error {
  code: 'NO_BROWSER' | 'BROWSER_EXITED' | 'TIMEOUT' | 'CDP' | 'ABORTED';
  constructor(message: string, code: BrowserLoginError['code'] = 'CDP') {
    super(message);
    this.name = 'BrowserLoginError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Browser discovery
// ---------------------------------------------------------------------------

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function findInPath(names: string[]): string | null {
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        if (isFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

/** Return Chromium-based browser executable candidates (in preference order). */
export function browserExecutableCandidates(platform = process.platform, env = process.env): string[] {
  const list: string[] = [];
  const push = (value: string | undefined | null) => {
    if (value && !list.includes(value)) list.push(value);
  };
  if (platform === 'win32') {
    const pf = env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA || '';
    push(path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    push(path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    if (local) push(path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    push(path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    push(path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    if (local) push(path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    push(path.join(pf, 'Chromium', 'Application', 'chrome.exe'));
    if (local) push(path.join(local, 'Chromium', 'Application', 'chrome.exe'));
    push(path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
    if (local) push(path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
  } else if (platform === 'darwin') {
    push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    push('/Applications/Chromium.app/Contents/MacOS/Chromium');
    push('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
    push(path.join(env.HOME || '', 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
  } else {
    push('/usr/bin/google-chrome');
    push('/usr/bin/google-chrome-stable');
    push('/usr/bin/chromium');
    push('/usr/bin/chromium-browser');
    push('/usr/bin/microsoft-edge');
    push('/usr/bin/microsoft-edge-stable');
    push('/snap/bin/chromium');
  }
  return list;
}

/**
 * Find a Chromium-based browser for the login helper. Honours an explicit
 * path, then DEEPSEEK_BROWSER_PATH, then standard Chrome/Edge/Chromium paths.
 */
export function findBrowserExecutable(preferred?: string): string | null {
  const explicit = (preferred || process.env.DEEPSEEK_BROWSER_PATH || '').trim().replace(/^"|"$/g, '');
  if (explicit) {
    if (isFile(explicit)) return explicit;
    // Allow a bare command name via PATH as well.
    const fromPath = findInPath([explicit]);
    if (fromPath) return fromPath;
    return null;
  }
  for (const candidate of browserExecutableCandidates()) {
    if (isFile(candidate)) return candidate;
  }
  if (process.platform === 'win32') {
    const names = ['chrome', 'msedge', 'chromium', 'brave'];
    const fromPath = findInPath(names);
    if (fromPath) return fromPath;
  } else {
    const fromPath = findInPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']);
    if (fromPath) return fromPath;
  }
  return null;
}

/** Allocate an unused TCP port on 127.0.0.1. */
export async function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Pure session-building helpers (unit-testable)
// ---------------------------------------------------------------------------

function cookieDomainMatches(domain: string | undefined, suffix: string): boolean {
  const clean = String(domain || '').replace(/^\./, '').toLowerCase();
  const target = suffix.replace(/^\./, '').toLowerCase();
  if (!clean) return true;
  return clean === target || clean.endsWith('.' + target);
}

/** Build a Cookie header from CDP cookies, keeping only DeepSeek domains. */
export function buildCookieHeader(cookies: BrowserCookie[] | null | undefined, domainSuffix = 'deepseek.com'): string {
  if (!Array.isArray(cookies)) return '';
  const byName = new Map<string, string>();
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') continue;
    if (!cookie.name) continue;
    if (!cookieDomainMatches(cookie.domain, domainSuffix)) continue;
    byName.set(cookie.name, cookie.value);
  }
  return [...byName.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function normalizeBrowserLocale(language: string | undefined): string | null {
  if (!language || typeof language !== 'string') return null;
  const trimmed = language.trim();
  if (!trimmed) return null;
  return trimmed.replace(/-/g, '_');
}

/**
 * Build a StoredSession from a page snapshot (localStorage + cookies).
 * Throws when no DeepSeek token is present yet.
 */
export function sessionFromBrowserState(state: BrowserPageState, cookies?: BrowserCookie[] | null): StoredSession {
  const localStorage = state && typeof state === 'object' && state.localStorage && typeof state.localStorage === 'object' ? state.localStorage : {};
  const cookieHeader = Array.isArray(cookies) && cookies.length > 0 ? buildCookieHeader(cookies) : state?.cookie || '';
  const input: Record<string, unknown> = { localStorage };
  if (cookieHeader) input.cookie = cookieHeader;
  const session = importSessionInput(input, 'browser-login');
  if (!session.token) throw new Error('No DeepSeek token found in browser state');
  if (typeof state.userAgent === 'string' && state.userAgent.trim()) {
    session.userAgent = state.userAgent.trim();
  }
  const locale = normalizeBrowserLocale(state.language);
  if (locale) session.locale = locale;
  const shumeiDeviceId = normalizeShumeiDeviceId(state.shumeiDeviceId);
  if (shumeiDeviceId) session.shumeiDeviceId = shumeiDeviceId;
  session.source = 'browser-login';
  return session;
}

export function hasBrowserLocalStorageToken(state: BrowserPageState | null | undefined): boolean {
  const ls = state?.localStorage;
  if (!ls || typeof ls !== 'object') return false;
  for (const [key, value] of Object.entries(ls)) {
    if (!/token|auth/i.test(key) || typeof value !== 'string') continue;
    try {
      if (normalizeToken(value)) return true;
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && typeof (parsed as any).value === 'string' && normalizeToken((parsed as any).value)) {
        return true;
      }
    } catch {
      // not JSON; normalizeToken already handled raw strings
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Minimal Chrome DevTools Protocol client over Node's global WebSocket
// ---------------------------------------------------------------------------

interface PendingCdpRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class CdpClient {
  readonly url: string;
  private factory?: WebSocketFactory;
  private connectTimeoutMs: number;
  private ws: WebSocketLike | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCdpRequest>();
  private connected = false;
  private connecting: Promise<void> | null = null;
  private eventListeners = new Set<(method: string, params: any) => void>();

  constructor(url: string, options: { factory?: WebSocketFactory; connectTimeoutMs?: number } = {}) {
    this.url = url;
    this.factory = options.factory;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  onEvent(listener: (method: string, params: any) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  connect(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<void>((resolve, reject) => {
      let settled = false;
      let ws: WebSocketLike;
      try {
        if (this.factory) {
          ws = this.factory(this.url);
        } else {
          const NativeWebSocket = (globalThis as any).WebSocket;
          if (typeof NativeWebSocket !== 'function') {
            throw new Error('Global WebSocket is unavailable (Node 22+ is required for the browser login helper)');
          }
          ws = new NativeWebSocket(this.url) as WebSocketLike;
        }
      } catch (error: any) {
        this.connecting = null;
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.ws = ws;

      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connected = true;
        this.connecting = null;
        resolve();
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connecting = null;
        reject(error);
      };
      const timer = setTimeout(() => {
        fail(new BrowserLoginError(`Timed out connecting to the browser DevTools socket after ${this.connectTimeoutMs}ms`, 'CDP'));
      }, this.connectTimeoutMs);

      ws.addEventListener('message', (event: any) => this.handleMessage(event));
      ws.addEventListener('close', () => {
        this.connected = false;
        const error = new Error('Browser DevTools connection closed');
        this.rejectAll(error);
        fail(error);
      });
      ws.addEventListener('error', (event: any) => {
        const detail = event?.message || event?.error?.message || '';
        const error = new Error(`Browser DevTools WebSocket error${detail ? `: ${detail}` : ''}`);
        if (!settled) fail(error);
        else this.rejectAll(error);
      });
      ws.addEventListener('open', () => succeed());
      if (ws.readyState === 1) succeed();
    });
    return this.connecting;
  }

  private handleMessage(event: any): void {
    let raw = event?.data;
    if (typeof raw !== 'string') {
      try {
        if (raw instanceof ArrayBuffer) raw = Buffer.from(raw).toString('utf8');
        else if (ArrayBuffer.isView(raw)) raw = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
        else raw = String(raw);
      } catch {
        return;
      }
    }
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const err = new Error(
          `${message.error.message || 'CDP error'}${message.error.code !== undefined ? ` (code ${message.error.code})` : ''}`,
        );
        pending.reject(err);
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method === 'string') {
      for (const listener of this.eventListeners) {
        try {
          listener(message.method, message.params);
        } catch {
          // listener failures must not break CDP routing
        }
      }
    }
  }

  private rejectAll(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (!this.ws || !this.connected) {
      return Promise.reject(new Error('CDP client is not connected'));
    }
    const id = this.nextId++;
    const ws = this.ws;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP request timed out after ${timeoutMs}ms: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error: any) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.connecting = null;
    this.rejectAll(new Error('CDP connection closed'));
    try {
      ws?.close();
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Browser launch + capture loop
// ---------------------------------------------------------------------------

export const PAGE_STATE_EXPRESSION = `(async () => {
  try {
    let shumeiDeviceId = null;
    try {
      if (window.SMSdk && typeof window.SMSdk.getDeviceId === 'function') {
        const value = await Promise.race([
          Promise.resolve(window.SMSdk.getDeviceId()),
          new Promise((resolve) => setTimeout(() => resolve(null), 1500))
        ]);
        if (typeof value === 'string' && value.trim()) shumeiDeviceId = value.trim();
      }
    } catch (error) {
      // The localStorage .thumbcache_* fallback is used when the SDK is not ready.
    }
    return {
      href: location.href,
      userAgent: navigator.userAgent,
      language: navigator.language,
      localStorage: Object.fromEntries(Object.entries(localStorage)),
      cookie: document.cookie,
      shumeiDeviceId
    };
  } catch (error) {
    return { href: location.href, error: String(error) };
  }
})()`;

function abortError(signal?: AbortSignal): BrowserLoginError {
  return new BrowserLoginError('Browser login was cancelled.', 'ABORTED');
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sleepSimple(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTargetSiteUrl(href: string | undefined, baseUrl: string): boolean {
  if (!href) return false;
  try {
    const target = new URL(href);
    const base = new URL(baseUrl);
    if (target.hostname === base.hostname) return true;
    return /(^|\.)deepseek\.com$/i.test(target.hostname);
  } catch {
    return false;
  }
}

async function evaluateJson<T>(cdp: CdpClient, expression: string, timeoutMs = 15_000): Promise<T | null> {
  const result = await cdp.send<any>(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    timeoutMs,
  );
  if (result?.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || 'Page evaluation failed');
  }
  return (result?.result?.value ?? null) as T | null;
}

async function fetchLocalJson<T>(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const timeout = init?.timeoutMs ?? 1500;
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return (await response.json()) as T;
}

async function waitForDevTools(
  port: number,
  child: ChildProcess,
  spawnErrorRef: { current: Error | null },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CdpTarget[]> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw abortError(signal);
    if (spawnErrorRef.current) {
      throw new BrowserLoginError(`Could not launch the browser: ${spawnErrorRef.current.message}`, 'BROWSER_EXITED');
    }
    if (child.exitCode !== null) {
      throw new BrowserLoginError(
        `The browser exited before DevTools became available (exit code ${child.exitCode}). ` +
          'Close any other window using the bridge login profile and try again.',
        'BROWSER_EXITED',
      );
    }
    try {
      const list = await fetchLocalJson<CdpTarget[]>(`http://127.0.0.1:${port}/json/list`, { timeoutMs: 1200 });
      if (Array.isArray(list)) return list;
    } catch (error) {
      lastError = error;
    }
    await sleepAbortable(250, signal);
  }
  const detail = lastError instanceof Error ? ` Last error: ${lastError.message}` : '';
  throw new BrowserLoginError(
    `Timed out waiting for browser DevTools on 127.0.0.1:${port}.${detail}`,
    'TIMEOUT',
  );
}

async function resolvePageTarget(port: number, baseUrl: string, initialList: CdpTarget[]): Promise<CdpTarget> {
  const pickTarget = (list: CdpTarget[]) =>
    list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl && isTargetSiteUrl(t.url, baseUrl));
  const existing = pickTarget(initialList);
  if (existing) return existing;

  // The login page may still be starting. Try opening an explicit target.
  for (const method of ['PUT', 'POST']) {
    try {
      const created = await fetchLocalJson<CdpTarget>(
        `http://127.0.0.1:${port}/json/new?${encodeURIComponent(`${baseUrl.replace(/\/+$/, '')}/sign_in`)}`,
        { method, timeoutMs: 2000 },
      );
      if (created?.webSocketDebuggerUrl) return created;
    } catch {
      // try next method / fall through
    }
  }
  const anyPage = initialList.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
  if (anyPage) return anyPage;

  // One last poll of /json/list.
  for (let i = 0; i < 10; i++) {
    await sleepSimple(300);
    try {
      const list = await fetchLocalJson<CdpTarget[]>(`http://127.0.0.1:${port}/json/list`, { timeoutMs: 1200 });
      const target = pickTarget(list) ?? list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) return target;
    } catch {
      // keep waiting
    }
  }
  throw new BrowserLoginError('The browser did not expose a usable page target.', 'CDP');
}

function userInfoFromUser(user: CurrentUser): BrowserUserInfo {
  return {
    id: String(user.id ?? ''),
    email: user.email ?? null,
    mobileNumber: user.mobile_number ?? null,
    provider: (user.id_profile as any)?.provider ?? null,
  };
}

/**
 * Launch an isolated Chromium browser window, wait for the user to log in to
 * chat.deepseek.com (password, Google, OTP, captcha â€” all handled by the real
 * browser UI), then capture the fresh token/settings/cookies via DevTools,
 * verify them with `getCurrentUser`, and close the browser.
 *
 * The helper never sees or stores the user's password and never automates or
 * bypasses captchas / WAF challenges.
 */
export async function browserLogin(options: BrowserLoginOptions = {}): Promise<BrowserLoginResult> {
  const baseUrl = (options.baseUrl || 'https://chat.deepseek.com').replace(/\/+$/, '');
  const loginUrl = options.loginUrl || `${baseUrl}/sign_in`;
  const profileDir = path.resolve(
    options.profileDir || path.join(os.tmpdir(), 'elhadry-deepseek-login', 'login-profile'),
  );
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  const pollIntervalMs = Math.max(200, options.pollIntervalMs ?? 1500);
  const signal = options.signal;

  const progress = (event: BrowserLoginProgress) => {
    try {
      options.onProgress?.(event);
    } catch {
      // progress listener failures are ignored
    }
  };

  if (signal?.aborted) throw abortError(signal);

  const browserPath = findBrowserExecutable(options.browserPath);
  if (!browserPath) {
    throw new BrowserLoginError(
      'No Chromium-based browser (Chrome, Edge, Chromium, Brave) was found. ' +
        'Install one or set DEEPSEEK_BROWSER_PATH / pass --browser <path>.',
      'NO_BROWSER',
    );
  }
  fs.mkdirSync(profileDir, { recursive: true });
  const port = options.port && options.port > 0 ? options.port : await getFreePort();

  progress({
    phase: 'starting',
    message: `Opening ${browserPath} (port ${port})â€¦`,
    browserPath,
    profileDir,
    port,
  });

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    '--new-window',
    loginUrl,
  ];

  const spawnErrorRef: { current: Error | null } = { current: null };
  let child: ChildProcess;
  try {
    child = spawn(browserPath, args, { stdio: 'ignore' });
  } catch (error: any) {
    throw new BrowserLoginError(`Could not launch the browser: ${error?.message ?? error}`, 'BROWSER_EXITED');
  }
  child.once('error', (error) => {
    spawnErrorRef.current = error instanceof Error ? error : new Error(String(error));
  });

  let cdp: CdpClient | null = null;
  try {
    progress({
      phase: 'waiting-for-browser',
      message: 'Waiting for the browser DevTools endpointâ€¦',
      browserPath,
      profileDir,
      port,
    });
    const list = await waitForDevTools(port, child, spawnErrorRef, 30_000, signal);
    const target = await resolvePageTarget(port, baseUrl, list);
    if (!target.webSocketDebuggerUrl) throw new BrowserLoginError('Browser page has no DevTools WebSocket URL.', 'CDP');

    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();
    try {
      await cdp.send('Runtime.enable', {}, 5000);
    } catch {
      // not fatal
    }
    try {
      await cdp.send('Network.enable', {}, 5000);
    } catch {
      // not fatal; Network.getAllCookies is still attempted later
    }
    if (target.url && !isTargetSiteUrl(target.url, baseUrl)) {
      try {
        await cdp.send('Page.navigate', { url: loginUrl }, 5000);
      } catch {
        // user can still navigate manually
      }
    }

    progress({
      phase: 'waiting-for-login',
      message:
        'Log in to DeepSeek in the opened browser window (password, Google, email code, or captcha). ' +
        'The window closes automatically once the session is captured.',
      browserPath,
      profileDir,
      port,
    });

    const deadline = Date.now() + timeoutMs;
    let lastVerifyError = '';
    let verifyingReported = false;
    // Remote verification is gentle: a failed profile check backs off (4s, 8s, 16s, 30s cap)
    // instead of hammering the API while the browser login is still settling.
    const VERIFY_BACKOFF_BASE_MS = 4000;
    const VERIFY_BACKOFF_MAX_MS = 30_000;
    let observedToken = '';
    let failedVerifyToken = '';
    let failedVerifyCount = 0;
    let nextVerifyAt = 0;

    while (Date.now() < deadline) {
      if (signal?.aborted) throw abortError(signal);
      if (child.exitCode !== null) {
        throw new BrowserLoginError(
          `The browser was closed before login completed (exit code ${child.exitCode}).`,
          'BROWSER_EXITED',
        );
      }

      let state: BrowserPageState | null = null;
      try {
        state = await evaluateJson<BrowserPageState>(cdp, PAGE_STATE_EXPRESSION, 8000);
      } catch (error: any) {
        // Navigation can briefly destroy the execution context; keep polling.
        lastVerifyError = String(error?.message ?? error);
        await sleepAbortable(pollIntervalMs, signal);
        continue;
      }

      if (!state || typeof state !== 'object' || state.error || !isTargetSiteUrl(state.href, baseUrl)) {
        await sleepAbortable(pollIntervalMs, signal);
        continue;
      }
      if (!hasBrowserLocalStorageToken(state)) {
        await sleepAbortable(pollIntervalMs, signal);
        continue;
      }

      let candidate: StoredSession;
      try {
        candidate = sessionFromBrowserState(state);
      } catch {
        await sleepAbortable(pollIntervalMs, signal);
        continue;
      }
      if (candidate.token !== observedToken) {
        observedToken = candidate.token;
        // A fresh token from the browser deserves a prompt verification and a clean backoff.
        nextVerifyAt = 0;
      }
      if (Date.now() < nextVerifyAt) {
        await sleepAbortable(pollIntervalMs, signal);
        continue;
      }
      try {
        const cookiesResult = await cdp.send<{ cookies?: BrowserCookie[] }>('Network.getAllCookies', {}, 8000);
        if (Array.isArray(cookiesResult.cookies) && cookiesResult.cookies.length > 0) {
          candidate = sessionFromBrowserState(state, cookiesResult.cookies);
        }
      } catch {
        // keep localStorage + document.cookie fallback
      }

      if (!verifyingReported) {
        verifyingReported = true;
        progress({
          phase: 'verifying',
          message: 'DeepSeek login detected; verifying the captured sessionâ€¦',
          browserPath,
          profileDir,
          port,
        });
      }

      try {
        const client = new DeepSeekClient(candidate);
        client.onSessionUpdate = (patch) => {
          if (patch.settingsJwt) candidate.settingsJwt = patch.settingsJwt;
          if (patch.token) candidate.token = patch.token;
        };
        const user = await client.getCurrentUser(signal);
        try {
          // Same as the web app right after login: report the device so DeepSeek can hand over any rotated token.
          const rotated = await client.checkDevice({ signal });
          if (rotated.rotated) candidate.token = rotated.token;
          markDeviceReported(client.token, client.deviceId);
        } catch (error) {
          if (signal?.aborted) throw abortError(signal);
          // Best-effort only; the captured token already verified.
        }
        const userInfo = userInfoFromUser(user);
        candidate.userInfo = userInfo;
        candidate.savedAt = new Date().toISOString();
        candidate.source = 'browser-login';
        progress({
          phase: 'success',
          message: `Logged in as ${userInfo.email || userInfo.mobileNumber || userInfo.id}.`,
          browserPath,
          profileDir,
          port,
          user: userInfo,
        });
        return { session: candidate, user, userInfo, browserPath, profileDir, port, loginUrl };
      } catch (error: any) {
        if (signal?.aborted) throw abortError(signal);
        lastVerifyError = String(error?.message ?? error);
        if (candidate.token === failedVerifyToken) failedVerifyCount += 1;
        else {
          failedVerifyToken = candidate.token;
          failedVerifyCount = 1;
        }
        const delay = Math.min(VERIFY_BACKOFF_BASE_MS * 2 ** (failedVerifyCount - 1), VERIFY_BACKOFF_MAX_MS);
        nextVerifyAt = Date.now() + delay;
        await sleepAbortable(pollIntervalMs, signal);
      }
    }

    const extra = lastVerifyError ? ` Last verification message: ${lastVerifyError}` : '';
    throw new BrowserLoginError(
      `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for DeepSeek login. ` +
        `Log in inside the browser window opened by the bridge (profile: ${profileDir}).${extra}`,
      'TIMEOUT',
    );
  } finally {
    await terminateBrowser(child, cdp);
  }
}

async function terminateBrowser(child: ChildProcess | null, cdp: CdpClient | null): Promise<void> {
  if (cdp) {
    try {
      await cdp.send('Browser.close', {}, 1200);
    } catch {
      // ignore
    }
    try {
      cdp.close();
    } catch {
      // ignore
    }
  }
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    if (child.pid) {
      try {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => {});
      } catch {
        // ignore
      }
    }
    await sleepSimple(150);
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  await sleepSimple(800);
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}
