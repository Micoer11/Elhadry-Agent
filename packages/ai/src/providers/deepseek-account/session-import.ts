/** Session input normalization helpers (adapted from the DeepSeek web bridge). */
import { extractShumeiDeviceIdFromCookies, normalizeShumeiDeviceId, normalizeToken } from './client.js';
import type { StoredSession } from './types.js';

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function findKey(obj: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    if (name in obj) return obj[name];
  }
  const lower = new Map(Object.keys(obj).map((k) => [k.toLowerCase(), k]));
  for (const name of names) {
    const real = lower.get(name.toLowerCase());
    if (real !== undefined) return obj[real];
  }
  return undefined;
}

/**
 * Normalize many possible user inputs into a `StoredSession`:
 *  - a raw bearer token string
 *  - `{"value":"<token>"}` (the localStorage `userToken` shape)
 *  - our own `.local/session.json`
 *  - `JSON.stringify(localStorage)` from chat.deepseek.com
 *  - an object with `token` / `authorization` / `userToken` / `localStorage` fields
 *  - a `Cookie` header string (stored for completeness; the API mostly uses Bearer)
 */
export function importSessionInput(input: unknown, source = 'manual-import'): StoredSession {
  let value: unknown = input;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) throw new Error('Empty session input');
    if (/^authorization\s*:/i.test(trimmed)) {
      value = trimmed.replace(/^[^:]+:\s*/, '');
    } else if (/^cookie\s*:/i.test(trimmed)) {
      throw new Error('A cookie header alone is not enough; paste the token or localStorage JSON (userToken).');
    } else {
      value = parseMaybeJson(trimmed);
    }
  }

  // Raw token string (possibly `Bearer xxx` or JSON string literal).
  if (typeof value === 'string') {
    const token = normalizeToken(value);
    if (!token) throw new Error('Could not find a token in the session input');
    return {
      token,
      source,
      savedAt: new Date().toISOString(),
    };
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Unsupported session input: expected a token string or JSON object');
  }

  let obj = value as Record<string, unknown>;
  // Unwrap common wrappers.
  const nested = findKey(obj, ['session', 'data', 'credentials', 'auth']);
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const combined = { ...(nested as Record<string, unknown>), ...obj };
    obj = combined;
  }
  const lsContainer = findKey(obj, ['localStorage', 'local_storage', 'storage']);
  if (lsContainer && typeof lsContainer === 'object' && !Array.isArray(lsContainer)) {
    obj = { ...(lsContainer as Record<string, unknown>), ...obj };
  }

  const rawTokenValue = findKey(obj, [
    'userToken',
    'token',
    'access_token',
    'accessToken',
    'authorization',
    'Authorization',
    'bearer',
    'value',
  ]);
  let parsedTokenValue: unknown = rawTokenValue;
  // userToken in DeepSeek localStorage is itself a JSON string {"value":"..."}.
  if (typeof parsedTokenValue === 'string') parsedTokenValue = parseMaybeJson(parsedTokenValue);
  let token = '';
  if (typeof parsedTokenValue === 'string') token = normalizeToken(parsedTokenValue);
  else if (parsedTokenValue && typeof parsedTokenValue === 'object') {
    token = normalizeToken((parsedTokenValue as any).value ?? (parsedTokenValue as any).token ?? '');
  }
  // Maybe an env-like flat object: look one level deeper for "DeepSeek token".
  if (!token) {
    for (const [key, val] of Object.entries(obj)) {
      if (!/token|auth/i.test(key) || typeof val !== 'string') continue;
      const maybe = parseMaybeJson(val);
      if (typeof maybe === 'string') {
        const t = normalizeToken(maybe);
        if (t) {
          token = t;
          break;
        }
      } else if (maybe && typeof maybe === 'object' && typeof (maybe as any).value === 'string') {
        const t = normalizeToken((maybe as any).value);
        if (t) {
          token = t;
          break;
        }
      }
    }
  }

  const deviceId = firstString(
    findKey(obj, ['deviceId', 'device_id', 'deepseek-device-id:chat', 'deepseek-device-id', 'x-device-id']),
  );
  const did = firstString(findKey(obj, ['did', '__ds_remote_feature_did', 'remote_feature_did']));
  const cookiesRaw = findKey(obj, ['cookies', 'cookie', 'Cookie']);
  const cookies = typeof cookiesRaw === 'string' ? cookiesRaw : undefined;
  let shumeiDeviceId =
    normalizeShumeiDeviceId(
      findKey(obj, ['shumeiDeviceId', 'shumei_device_id', 'shumeiDeviceID']),
    ) ?? '';
  if (!shumeiDeviceId) {
    for (const [key, val] of Object.entries(obj)) {
      if (!/thumbcache/i.test(key) || typeof val !== 'string') continue;
      const normalized = normalizeShumeiDeviceId(val);
      if (normalized) {
        shumeiDeviceId = normalized;
        break;
      }
    }
  }
  if (!shumeiDeviceId && cookies) shumeiDeviceId = extractShumeiDeviceIdFromCookies(cookies) ?? '';
  const settingsJwtRaw = findKey(obj, ['settingsJwt', 'settings_jwt', 'x-settings-token']);
  const settingsJwt = extractSettingsJwt(settingsJwtRaw);
  const baseUrl = firstString(findKey(obj, ['baseUrl', 'base_url', 'apiBase', 'api_base']));
  const locale = firstString(findKey(obj, ['locale']));

  if (!token) {
    throw new Error(
      'Could not find a DeepSeek token. Paste the value of localStorage.userToken (or JSON.stringify(localStorage) from chat.deepseek.com).',
    );
  }

  const result: StoredSession = {
    token,
    savedAt: new Date().toISOString(),
    source,
  };
  if (deviceId) result.deviceId = deviceId;
  if (did) result.did = did;
  if (shumeiDeviceId) result.shumeiDeviceId = shumeiDeviceId;
  if (settingsJwt) result.settingsJwt = settingsJwt;
  if (cookies) result.cookies = cookies;
  if (baseUrl) result.baseUrl = baseUrl;
  if (locale) result.locale = locale;
  return result;
}

/**
 * Extract the short-lived settings JWT from the localStorage shapes used by
 * chat.deepseek.com: either a raw string or `{"value":{"ownerHash","jwt"}}`.
 */
export function extractSettingsJwt(raw: unknown): string | null {
  let value: unknown = parseMaybeJson(raw);
  for (let depth = 0; depth < 4 && value && typeof value === 'object'; depth++) {
    const obj = value as Record<string, unknown>;
    value = obj.jwt ?? obj.value ?? obj.token;
  }
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Safe, non-secret view of a config for API responses and logs. */
