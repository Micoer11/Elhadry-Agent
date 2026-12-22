import { Worker } from 'node:worker_threads';

/** Challenge returned by POST /api/v0/chat/create_pow_challenge */
export interface PowChallenge {
  algorithm: string;
  challenge: string;
  salt: string;
  signature: string;
  difficulty: number;
  /** Milliseconds since epoch. */
  expire_at: number;
  expire_after?: number;
  target_path: string;
}

export interface PowPayload {
  algorithm: string;
  challenge: string;
  salt: string;
  answer: number;
  signature: string;
  target_path: string;
}

export interface PowSolution {
  payload: PowPayload;
  durationMs: number;
}

export class PowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PowError';
  }
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Solve a DeepSeekHashV1 challenge in a worker thread.
 *
 * The worker runs DeepSeek's own bundled solver, so the answer is bit-for-bit
 * identical to what chat.deepseek.com would send. Solving usually takes a few
 * seconds depending on CPU and difficulty.
 */
export function solvePow(
  challenge: PowChallenge,
  options: { signal?: AbortSignal; timeoutMs?: number; targetPath?: string } = {},
): Promise<PowSolution> {
  const { signal, timeoutMs = 90_000, targetPath = challenge.target_path } = options;

  if (challenge.algorithm !== 'DeepSeekHashV1') {
    return Promise.reject(new PowError(`Unsupported PoW algorithm: ${challenge.algorithm}`));
  }
  if (signal?.aborted) return Promise.reject(abortError(signal));

  return new Promise<PowSolution>((resolve, reject) => {
    const startedAt = Date.now();
    const worker = new Worker(new URL('./worker-entry.cjs', import.meta.url));
    let settled = false;

    const cleanup = () => {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', onAbort);
      worker.removeAllListeners();
      // Swallow any late errors while the thread is being torn down.
      worker.on('error', () => {});
      void worker.terminate().catch(() => {});
    };

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const onAbort = () => finish(() => reject(abortError(signal)));
    signal?.addEventListener('abort', onAbort, { once: true });

    const timeout = setTimeout(() => {
      finish(() => reject(new PowError(`PoW solving timed out after ${timeoutMs}ms`)));
    }, timeoutMs);

    worker.on('message', (message: any) => {
      if (message?.type === 'pow-answer') {
        const answer = Number(message.answer?.answer);
        if (!Number.isFinite(answer)) {
          finish(() => reject(new PowError('PoW worker returned an invalid answer')));
          return;
        }
        const payload: PowPayload = {
          algorithm: challenge.algorithm,
          challenge: challenge.challenge,
          salt: challenge.salt,
          answer,
          signature: challenge.signature,
          target_path: targetPath,
        };
        finish(() => resolve({ payload, durationMs: Date.now() - startedAt }));
      } else if (message?.type === 'pow-error') {
        finish(() => reject(new PowError(String(message.error ?? 'PoW solving failed'))));
      }
    });

    worker.on('error', (error) => {
      finish(() => reject(new PowError(`PoW worker crashed: ${error?.message ?? error}`)));
    });

    worker.on('exit', (code) => {
      if (!settled) {
        finish(() => reject(new PowError(`PoW worker exited before answering (code ${code})`)));
      }
    });

    worker.postMessage({
      algorithm: challenge.algorithm,
      challenge: challenge.challenge,
      salt: challenge.salt,
      signature: challenge.signature,
      difficulty: challenge.difficulty,
      expireAt: challenge.expire_at,
    });
  });
}

/** Build the base64 value expected in the `x-ds-pow-response` header. */
export function encodePowHeader(payload: PowPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}
