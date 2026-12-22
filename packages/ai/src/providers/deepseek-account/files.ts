import { randomBytes } from 'node:crypto';
import type { DeepSeekFileInfo, MessageFragment } from './types.js';

// ---------------------------------------------------------------------------
// File parse statuses (mirrors the chat.deepseek.com web client)
// ---------------------------------------------------------------------------

export const FILE_PARSE_STATUSES = [
  'PENDING',
  'PARSING',
  'SUCCESS',
  'FAILED',
  'CONTENT_FILTER',
  'CONTENT_TOO_LONG',
  'CANCELLED',
  'CONTENT_EMPTY',
  '_CUSTOM_SYSTEM_ERROR_FAIL',
  '_CUSTOM_FROM_SHARE',
] as const;

const FINISHED_STATUSES = new Set<string>([
  'SUCCESS',
  'FAILED',
  'CONTENT_FILTER',
  'CONTENT_TOO_LONG',
  'CANCELLED',
  'CONTENT_EMPTY',
  '_CUSTOM_SYSTEM_ERROR_FAIL',
]);

const ERROR_STATUSES = new Set<string>([
  'FAILED',
  'CONTENT_FILTER',
  'CONTENT_TOO_LONG',
  'CANCELLED',
  'CONTENT_EMPTY',
  '_CUSTOM_SYSTEM_ERROR_FAIL',
]);

export function isFileParseFinished(status: string | null | undefined): boolean {
  return FINISHED_STATUSES.has(String(status ?? ''));
}

export function isFileParseError(file: Pick<DeepSeekFileInfo, 'status' | 'auditResult'> | string | null | undefined, auditResult?: string | null): boolean {
  if (file && typeof file === 'object') {
    if (file.auditResult === 'reject') return true;
    return ERROR_STATUSES.has(String(file.status ?? ''));
  }
  if (auditResult === 'reject') return true;
  return ERROR_STATUSES.has(String(file ?? ''));
}

/** True when a file finished parsing and can be attached to a chat message. */
export function isFileReady(file: Pick<DeepSeekFileInfo, 'status' | 'auditResult'> | null | undefined): boolean {
  return Boolean(file) && file!.status === 'SUCCESS' && file!.auditResult !== 'reject';
}

/** Short human-readable status/error text for CLI and GUI chips. */
export function describeFileStatus(
  file: (Pick<DeepSeekFileInfo, 'status' | 'auditResult'> & { errorCode?: number | null }) | string,
): string {
  const status = typeof file === 'string' ? file : String(file.status ?? '');
  const audit = typeof file === 'string' ? null : file.auditResult;
  if (status === 'SUCCESS') {
    return audit === 'reject' ? 'Blocked by content moderation' : 'Ready';
  }
  if (status === 'PENDING') return 'Queued for parsing';
  if (status === 'PARSING') return 'Parsingâ€¦';
  if (status === 'CONTENT_FILTER' || audit === 'reject') return 'Blocked by content moderation';
  if (status === 'CONTENT_TOO_LONG') return 'File content is too long';
  if (status === 'CONTENT_EMPTY') return 'No readable text found in file';
  if (status === 'CANCELLED') return 'Parsing was cancelled';
  if (status === '_CUSTOM_SYSTEM_ERROR_FAIL') return 'DeepSeek could not parse this file';
  if (status === 'FAILED') return 'File parsing failed';
  return status || 'Unknown status';
}

// ---------------------------------------------------------------------------
// Upload error codes
// ---------------------------------------------------------------------------

export const UPLOAD_FILE_ERROR_CODES = {
  OK: 0,
  EMPTY_FILE_NAME: 1,
  EMPTY_FILE: 2,
  FILE_OVER_SIZE: 3,
  FILE_NAME_TOO_LONG: 4,
  API_ERROR: 5,
  RPD_RATE_LIMIT: 7,
  CONCURRENCY_RATE_LIMIT: 8,
  UNSUPPORTED_FILE_TYPE: 9,
  BROKEN_DATA_RECEIVED: 13,
  MUTE: 14,
  SERVER_BUSY: 15,
  USAGE_QUOTA_EXCEEDED: 16,
} as const;

export const FORK_FILE_TASK_ERROR_CODES = {
  OK: 0,
  TASK_NOT_FOUND: 1,
  MODEL_KIND_SATISFIED: 2,
  NOT_FORKABLE: 3,
} as const;

export interface UploadErrorDescription {
  code: number;
  name: string;
  message: string;
  retryable: boolean;
  serverBusy: boolean;
}

/** Non-retryable upload biz codes observed in the web client. */
const NON_RETRYABLE = new Set<number>([1, 2, 3, 4, 9, 14, 16]);
/** Biz codes after which the web client pauses uploads as "server busy". */
const SERVER_BUSY = new Set<number>([7, 8, 15, 16]);

const UPLOAD_ERROR_NAMES: Record<number, string> = {
  1: 'EMPTY_FILE_NAME',
  2: 'EMPTY_FILE',
  3: 'FILE_OVER_SIZE',
  4: 'FILE_NAME_TOO_LONG',
  5: 'API_ERROR',
  7: 'RPD_RATE_LIMIT',
  8: 'CONCURRENCY_RATE_LIMIT',
  9: 'UNSUPPORTED_FILE_TYPE',
  13: 'BROKEN_DATA_RECEIVED',
  14: 'MUTE',
  15: 'SERVER_BUSY',
  16: 'USAGE_QUOTA_EXCEEDED',
  40002: 'MISSING_TOKEN',
  40003: 'INVALID_TOKEN',
  40006: 'REQUEST_DECRYPT_FAILED',
  40007: 'REQUEST_DECRYPT_NOT_ALLOWED',
  40012: 'USER_IS_BANNED',
  40029: 'IP_ACCESS_RESTRICTED',
  40300: 'POW_HEADER_ERROR',
  40301: 'INVALID_POW_RESPONSE',
  40303: 'CHALLENGE_REQUIRED',
  40304: 'CHALLENGE_FAILED',
  50006: 'MUTED',
};

const UPLOAD_ERROR_MESSAGES: Record<number, string> = {
  1: 'File name is empty.',
  2: 'The file is empty.',
  3: 'The file is too large for this model.',
  4: 'The file name is too long.',
  5: 'DeepSeek could not process the upload. Please try again.',
  7: 'Daily upload limit reached. Try again later.',
  8: 'Too many uploads at the same time. Wait a moment and retry.',
  9: 'This file type is not supported.',
  13: 'The upload data was corrupted. Please try again.',
  14: 'This account is muted and cannot upload files.',
  15: 'DeepSeek is busy right now. Please try again shortly.',
  16: 'File upload quota exceeded.',
  40012: 'This DeepSeek account has been suspended.',
  40029: 'DeepSeek restricted requests from this network (IP_ACCESS_RESTRICTED). Try again later.',
  40300: 'Upload proof-of-work header failed validation (pow_failed).',
  40301: 'Upload proof-of-work answer was rejected (pow_failed).',
  40304: 'The captcha verification failed or expired. Try again.',
  50006: 'This account is muted and cannot upload files.',
};

export function describeUploadError(code: number, fallbackMessage?: string): UploadErrorDescription | null {
  if (!Number.isFinite(code) || code === 0) return null;
  const name = UPLOAD_ERROR_NAMES[code];
  if (!name) return null;
  return {
    code,
    name,
    message: UPLOAD_ERROR_MESSAGES[code] ?? fallbackMessage ?? `Upload failed (code ${code})`,
    retryable: !NON_RETRYABLE.has(code),
    serverBusy: SERVER_BUSY.has(code) || code === 40029,
  };
}

// ---------------------------------------------------------------------------
// File normalization / message extraction
// ---------------------------------------------------------------------------

function pick(source: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (source[key] !== undefined) return source[key];
  }
  return undefined;
}

function normalizeAuditResult(value: unknown): 'pass' | 'reject' | 'unknown' | null {
  return value === 'pass' || value === 'reject' || value === 'unknown' ? value : null;
}

function toFiniteNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Convert a raw API file object (snake_case or camelCase) to the canonical shape. */
export function normalizeFileInfo(raw: unknown): DeepSeekFileInfo {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const isImage = Boolean(pick(obj, 'isImage', 'is_image'));
  const out: DeepSeekFileInfo = {
    id: String(pick(obj, 'id') ?? ''),
    signedPath: (pick(obj, 'signedPath', 'signed_path') as string | null | undefined) ?? null,
    fileName: String(pick(obj, 'fileName', 'file_name') ?? ''),
    status: String(pick(obj, 'status') ?? ''),
    retryable: Boolean(pick(obj, 'retryable')),
    fileSize: toFiniteNumber(pick(obj, 'fileSize', 'file_size'), 0),
    auditResult: normalizeAuditResult(pick(obj, 'auditResult', 'audit_result')),
    insertedAt: toFiniteNumber(pick(obj, 'insertedAt', 'inserted_at'), 0),
    updatedAt: toFiniteNumber(pick(obj, 'updatedAt', 'updated_at'), 0),
    tokenUsage: toFiniteNumber(pick(obj, 'tokenUsage', 'token_usage'), 0),
    errorCode: (() => {
      const value = pick(obj, 'errorCode', 'error_code');
      if (value === null || value === undefined) return null;
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    })(),
    fromShare: Boolean(pick(obj, 'fromShare', 'from_share')),
    isImage,
  };
  if (isImage) {
    out.width = toFiniteNumber(pick(obj, 'width'), 0);
    out.height = toFiniteNumber(pick(obj, 'height'), 0);
  }
  return out;
}

/**
 * Extract files attached to a chat message. The web client stores them in the
 * first fragment with `type: "FILE"` (`{type:"FILE", id:-2, files:[...]}`).
 */
export function extractMessageFiles(message: { fragments?: MessageFragment[] | unknown } | null | undefined): DeepSeekFileInfo[] {
  const fragments = Array.isArray(message?.fragments) ? (message!.fragments as Array<Record<string, unknown>>) : [];
  const fileFragment = fragments.find((f) => f && f.type === 'FILE');
  const files = fileFragment && Array.isArray(fileFragment.files) ? fileFragment.files : [];
  return files.map(normalizeFileInfo).filter((file) => file.id !== '' || file.fileName !== '');
}

// ---------------------------------------------------------------------------
// Multipart helpers (no external dependencies)
// ---------------------------------------------------------------------------

export interface BuiltMultipartBody {
  body: Buffer;
  contentType: string;
  boundary: string;
}

function sanitizeHeaderFileName(fileName: string): string {
  return fileName.replace(/[\r\n]/g, '').replace(/"/g, '%22');
}

export function buildMultipartFileBody(
  fileName: string,
  data: Buffer | Uint8Array | string,
  contentType = 'application/octet-stream',
  boundary = `----DeepSeekBridgeBoundary${randomBytes(12).toString('hex')}`,
): BuiltMultipartBody {
  const name = sanitizeHeaderFileName(fileName);
  if (!name) throw new Error('File name is required');
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as any);
  const partContentType = (contentType || 'application/octet-stream').replace(/[\r\n]/g, '');
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${name}"\r\n` +
      `Content-Type: ${partContentType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    body: Buffer.concat([head, buffer, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
    boundary,
  };
}

export interface MultipartFilePart {
  fieldName: string;
  fileName: string;
  contentType: string;
  data: Buffer;
}

export interface ParsedMultipartForm {
  files: MultipartFilePart[];
  fields: Record<string, string>;
}

function parseContentDisposition(value: string): { name: string; fileName: string } {
  let name = '';
  let fileName = '';
  const nameMatch = /(?:^|;)\s*name="([^"]*)"/i.exec(value);
  if (nameMatch) name = nameMatch[1];
  const starMatch = /(?:^|;)\s*filename\*=([^;]+)/i.exec(value);
  if (starMatch) {
    let raw = starMatch[1].trim();
    if (/^utf-8''/i.test(raw)) raw = raw.slice(7);
    try {
      fileName = decodeURIComponent(raw);
    } catch {
      fileName = raw;
    }
  }
  if (!fileName) {
    const fileMatch = /(?:^|;)\s*filename="([^"]*)"/i.exec(value);
    if (fileMatch) fileName = fileMatch[1];
  }
  // Strip any path components that a client might have included.
  fileName = fileName.replace(/^.*[\\/]/, '');
  return { name, fileName };
}

/** Parse a `multipart/form-data` request body. Throws on malformed input. */
export function parseMultipartForm(body: Buffer | Uint8Array | string, contentTypeHeader: string | undefined): ParsedMultipartForm {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body as any);
  const contentType = String(contentTypeHeader ?? '');
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!/^multipart\/form-data/i.test(contentType) || !boundaryMatch) {
    throw new Error('Expected a multipart/form-data body with a boundary');
  }
  const boundary = (boundaryMatch[1] || boundaryMatch[2] || '').trim();
  if (!boundary) throw new Error('Multipart boundary is missing');

  const files: MultipartFilePart[] = [];
  const fields: Record<string, string> = {};
  const initial = Buffer.from(`--${boundary}`, 'utf8');
  const crlfMarker = Buffer.from(`\r\n--${boundary}`, 'utf8');
  const lfMarker = Buffer.from(`\n--${boundary}`, 'utf8');

  let pos = buffer.indexOf(initial);
  if (pos === -1) throw new Error('Multipart boundary not found in body');

  while (pos !== -1) {
    let cursor = pos + initial.length;
    // Closing delimiter: --boundary--
    if (buffer[cursor] === 0x2d && buffer[cursor + 1] === 0x2d) break;
    if (buffer[cursor] === 0x0d && buffer[cursor + 1] === 0x0a) cursor += 2;
    else if (buffer[cursor] === 0x0a) cursor += 1;

    let next = buffer.indexOf(crlfMarker, cursor);
    let usedCrlf = true;
    if (next === -1) {
      next = buffer.indexOf(lfMarker, cursor);
      usedCrlf = false;
    }
    if (next === -1) throw new Error('Malformed multipart body: missing closing boundary');
    const partBytes = buffer.subarray(cursor, next);
    const afterBoundary = next + (usedCrlf ? crlfMarker.length : lfMarker.length);
    const isClosing = buffer[afterBoundary] === 0x2d && buffer[afterBoundary + 1] === 0x2d;
    // Point at the start of the next boundary (the `--boundary` after the CRLF/LF).
    pos = isClosing ? -1 : afterBoundary - initial.length;

    let headerEnd = partBytes.indexOf(Buffer.from('\r\n\r\n'));
    let sepLen = 4;
    if (headerEnd === -1) {
      headerEnd = partBytes.indexOf(Buffer.from('\n\n'));
      sepLen = 2;
    }
    if (headerEnd === -1) continue;
    const headerText = partBytes.subarray(0, headerEnd).toString('utf8');
    const data = Buffer.from(partBytes.subarray(headerEnd + sepLen));
    const headers: Record<string, string> = {};
    for (const line of headerText.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
    const disposition = parseContentDisposition(headers['content-disposition'] ?? '');
    if (!disposition.name) continue;
    if (headers['content-disposition'] && /filename\*?=/i.test(headers['content-disposition'])) {
      files.push({
        fieldName: disposition.name,
        fileName: disposition.fileName || 'upload.bin',
        contentType: headers['content-type'] || 'application/octet-stream',
        data,
      });
    } else {
      fields[disposition.name] = data.toString('utf8');
    }
  }

  return { files, fields };
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/plain',
  '.py': 'text/x-python',
  '.java': 'text/plain',
  '.c': 'text/plain',
  '.cpp': 'text/plain',
  '.h': 'text/plain',
  '.log': 'text/plain',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

/** Best-effort MIME type from a file name/extension. */
export function guessContentType(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  if (idx === -1) return 'application/octet-stream';
  return MIME_BY_EXTENSION[fileName.slice(idx).toLowerCase()] ?? 'application/octet-stream';
}
