/**
 * Reducer for DeepSeek's streaming JSON-patch-like delta protocol.
 *
 * Examples observed from chat.deepseek.com:
 *   data: {"v":{"response":{...initial message...}}}                 -> SET root
 *   data: {"p":"response/fragments/-1/content","o":"APPEND","v":"x"} -> append text to last fragment
 *   data: {"v":"y"}                                                  -> inherits path+op (APPEND)
 *   data: {"p":"response","o":"BATCH","v":[{"p":"status","v":"FINISHED"}]}
 *
 * Objects may omit `p` and/or `o`; the previous path/op is reused (sticky
 * state), exactly like DeepSeek's frontend delta parser (`E0` in main.js).
 */

export interface RawDelta {
  p?: string;
  o?: 'SET' | 'APPEND' | 'BATCH' | string;
  v?: any;
}

export interface DeltaOperation {
  path: string;
  op: 'SET' | 'APPEND' | string;
  value: any;
}

function isIndexToken(token: string): boolean {
  return /^-?\d+$/.test(token);
}

function resolveIndex(length: number, token: string): number {
  const n = Number(token);
  if (!Number.isInteger(n)) throw new Error(`Invalid array index: ${token}`);
  return n < 0 ? length + n : n;
}

/** Parse one raw delta into a flat list of operations without applying them. */
export function parseDeltaOperations(item: RawDelta, state?: { lastOp: string; lastPath: string }): DeltaOperation[] {
  const sticky = state ?? { lastOp: 'SET', lastPath: '' };
  const op = item.o ?? sticky.lastOp;
  const path = item.p ?? sticky.lastPath;
  sticky.lastOp = op;
  sticky.lastPath = path;

  if (op === 'BATCH') {
    if (!Array.isArray(item.v)) throw new Error('BATCH delta requires an array value');
    // Sub-operations have their own sticky state, then inherit the parent path.
    const innerState = { lastOp: 'SET', lastPath: '' };
    const ops: DeltaOperation[] = [];
    for (const sub of item.v as RawDelta[]) {
      const subOps = parseDeltaOperations(sub, innerState);
      for (const subOp of subOps) {
        ops.push({ ...subOp, path: path ? `${path}/${subOp.path}` : subOp.path });
      }
    }
    return ops;
  }
  return [{ path, op, value: item.v }];
}

/** Apply a single resolved operation to a mutable root object. */
export function applyDeltaOperation(root: any, operation: DeltaOperation): any {
  const { path, op, value } = operation;
  const tokens = path.split('/').filter((t) => t.length > 0);

  if (tokens.length === 0) {
    if (op === 'APPEND') {
      if (typeof root === 'string') return root + String(value ?? '');
      if (Array.isArray(root) && Array.isArray(value)) {
        root.push(...value);
        return root;
      }
      return value;
    }
    return value;
  }

  // Root can be replaced by SET "" first; make sure containers exist.
  if (root === null || root === undefined || typeof root !== 'object') root = {};

  let container: any = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i];
    const nextToken = tokens[i + 1];
    if (Array.isArray(container)) {
      const idx = resolveIndex(container.length, token);
      if (container[idx] === null || container[idx] === undefined || typeof container[idx] !== 'object') {
        container[idx] = isIndexToken(nextToken) ? [] : {};
      }
      container = container[idx];
    } else {
      if (container[token] === null || container[token] === undefined || typeof container[token] !== 'object') {
        container[token] = isIndexToken(nextToken) ? [] : {};
      }
      container = container[token];
    }
  }

  const last = tokens[tokens.length - 1];
  if (Array.isArray(container)) {
    const idx = resolveIndex(container.length, last);
    if (op === 'APPEND') {
      const current = container[idx];
      if (typeof current === 'string') container[idx] = current + String(value ?? '');
      else if (Array.isArray(current) && Array.isArray(value)) current.push(...value);
      else container[idx] = value;
    } else {
      container[idx] = value;
    }
  } else {
    if (op === 'APPEND') {
      const current = container[last];
      if (typeof current === 'string') container[last] = current + String(value ?? '');
      else if (Array.isArray(current) && Array.isArray(value)) current.push(...value);
      else container[last] = value;
    } else {
      container[last] = value;
    }
  }
  return root;
}

/** Stateful reducer for one DeepSeek SSE stream. */
export class DeltaReducer {
  root: any = null;
  private sticky = { lastOp: 'SET', lastPath: '' };

  /** Parse and apply one raw delta object. Returns the operations that were applied. */
  apply(item: RawDelta): DeltaOperation[] {
    const operations = parseDeltaOperations(item, this.sticky);
    for (const operation of operations) {
      this.root = applyDeltaOperation(this.root, operation);
    }
    return operations;
  }

  /** Current reconstructed `response` object (assistant message). */
  get response(): any {
    return this.root && typeof this.root === 'object' ? (this.root.response ?? null) : null;
  }
}

/** Extract visible answer text from fragments (RESPONSE fragments). */
export function extractTextFromFragments(fragments: unknown): string {
  if (!Array.isArray(fragments)) return '';
  return fragments
    .filter((f: any) => f && f.type === 'RESPONSE' && typeof f.content === 'string')
    .map((f: any) => f.content)
    .join('');
}

/** Extract reasoning/thinking text from fragments (THINK fragments). */
export function extractThinkingFromFragments(fragments: unknown): string {
  if (!Array.isArray(fragments)) return '';
  return fragments
    .filter((f: any) => f && typeof f.type === 'string' && f.type.startsWith('THINK') && typeof f.content === 'string')
    .map((f: any) => f.content)
    .join('');
}

/** Collect all reference objects attached to fragments. */
export function extractReferences(fragments: unknown): any[] {
  if (!Array.isArray(fragments)) return [];
  const refs: any[] = [];
  for (const fragment of fragments) {
    if (fragment && Array.isArray((fragment as any).references)) {
      refs.push(...(fragment as any).references);
    }
  }
  return refs;
}
