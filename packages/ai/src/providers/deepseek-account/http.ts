import http from 'node:http';
import https from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { DeepSeekAbortError } from './errors.js';

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  stream: IncomingMessage;
}

/**
 * Low-level HTTP(S) request using node:http(s).
 *
 * We deliberately avoid the global fetch implementation: Bun's fetch was
 * observed resetting long-lived SSE POST requests to chat.deepseek.com
 * (ECONNRESET), while node:https works reliably on both Bun and Node.
 */
export function httpRequest(url: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
  const { method = 'GET', headers = {}, body, signal, timeoutMs } = options;

  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DeepSeekAbortError());
  }

  return new Promise<HttpResponse>((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'http:' ? http : https;
    const requestHeaders: Record<string, string> = { ...headers };
    if (body !== undefined && requestHeaders['content-length'] === undefined) {
      requestHeaders['content-length'] = String(Buffer.byteLength(body));
    }

    const req = transport.request(
      parsed,
      {
        method,
        headers: requestHeaders,
        // Chat endpoints are HTTPS; keep TLS verification on.
      },
      (res) => {
        cleanup();
        if (signal) {
          // Keep aborting an in-flight streaming response after headers arrive.
          const onStreamAbort = () => {
            const err = signal.reason instanceof Error ? signal.reason : new DeepSeekAbortError();
            res.destroy(err);
          };
          if (signal.aborted) onStreamAbort();
          else {
            signal.addEventListener('abort', onStreamAbort, { once: true });
            res.once('close', () => signal.removeEventListener('abort', onStreamAbort));
          }
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, stream: res });
      },
    );

    let settled = false;
    const onAbort = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new DeepSeekAbortError();
      req.destroy(err);
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs && timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      });
    }

    req.on('error', (error) => {
      if (!settled) {
        settled = true;
        cleanup();
        if (signal?.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new DeepSeekAbortError());
        } else {
          reject(error);
        }
      }
    });

    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Read a response stream completely into a UTF-8 string. */
export async function readStreamText(stream: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}
