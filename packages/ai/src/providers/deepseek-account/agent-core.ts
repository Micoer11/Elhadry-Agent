import { createHash } from 'node:crypto';
import {
  buildBootstrapPrompt,
  buildSystemUpdate,
  formatToolResults,
  parseToolCalls,
  prependSystemUpdate,
  validateToolDefinition,
  type ToolCallParseError,
} from './tools.js';
import type {
  AgentRunResult,
  AgentToolStep,
  JsonSchema,
  ToolCall,
  ToolDefinition,
  ToolHandlerMap,
  ToolResult,
} from './types.js';

// ---------------------------------------------------------------------------
// Provider-neutral conversation adapter
// ---------------------------------------------------------------------------

export interface ModelDelta {
  thinkingDelta: string;
  contentDelta: string;
  thinking: string;
  content: string;
}

export interface SendOptions {
  onDelta?: (delta: ModelDelta) => void;
  onMeta?: (meta: { type: string; [key: string]: unknown }) => void;
  signal?: AbortSignal;
  /** Uploaded file ids attached to this user message (first model call only in PromptAgent). */
  fileIds?: string[];
}

export interface SendResult {
  text: string;
  thinking: string;
  messageId?: number | string | null;
  title?: string | null;
  status?: string;
  raw?: unknown;
}

/**
 * Minimal interface a provider conversation must implement so the shared
 * PromptAgent (system prompt + prompt-based tool loop) can drive it.
 * DeepSeek and ChatGPT adapters both implement this.
 */
export interface ProviderConversation {
  readonly sessionId: string;
  send(text: string, options?: SendOptions): Promise<SendResult>;
}

// ---------------------------------------------------------------------------
// Agent state persistence
// ---------------------------------------------------------------------------

export interface AgentSessionState {
  /** Hash of system prompt + tool definitions last sent in this conversation. */
  signature: string;
  initialized: boolean;
}

export interface AgentStateStore {
  load(sessionId: string): AgentSessionState | null;
  save(sessionId: string, state: AgentSessionState): void;
}

export class MemoryAgentStateStore implements AgentStateStore {
  private map = new Map<string, AgentSessionState>();
  load(sessionId: string): AgentSessionState | null {
    return this.map.get(sessionId) ?? null;
  }
  save(sessionId: string, state: AgentSessionState): void {
    this.map.set(sessionId, { ...state });
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type AgentEvent =
  | { type: 'model_start'; step: number; prompt: string }
  | {
      type: 'delta';
      step: number;
      thinkingDelta: string;
      contentDelta: string;
      thinking: string;
      content: string;
    }
  | {
      type: 'model_done';
      step: number;
      text: string;
      thinking: string;
      messageId?: number | string | null;
      title?: string | null;
    }
  | { type: 'tool_call'; step: number; calls: ToolCall[] }
  | { type: 'tool_result'; step: number; result: ToolResult }
  | { type: 'tool_parse_error'; step: number; errors: ToolCallParseError[] }
  | { type: 'meta'; step: number; meta: { type: string; [key: string]: unknown } };

export interface AgentRunOptions {
  system?: string;
  tools?: ToolDefinition[];
  handlers?: ToolHandlerMap;
  maxSteps?: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  /** Set false for stateless one-shot use (CLI) so instructions are re-sent. */
  useState?: boolean;
  /** Uploaded file ids to attach to the first model call (the user's message). */
  fileIds?: string[];
}

// ---------------------------------------------------------------------------
// Instruction helpers
// ---------------------------------------------------------------------------

function cleanTools(tools: ToolDefinition[] | undefined): ToolDefinition[] {
  if (!Array.isArray(tools)) return [];
  const output: ToolDefinition[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    const issues = validateToolDefinition(tool);
    if (issues.length > 0) {
      throw new Error(`Invalid tool definition "${(tool as any)?.name ?? '?'}": ${issues.join('; ')}`);
    }
    if (seen.has(tool.name)) throw new Error(`Duplicate tool definition: ${tool.name}`);
    seen.add(tool.name);
    output.push(tool);
  }
  return output;
}

export function instructionsSignature(system: string | undefined, tools: ToolDefinition[]): string {
  const cleanSystem = (system ?? '').trim();
  if (!cleanSystem && tools.length === 0) return 'none';
  const payload = JSON.stringify({
    system: cleanSystem,
    tools: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
  });
  return createHash('sha256').update(payload).digest('hex');
}

/** Basic JSON-schema-ish validation for top-level object arguments. */
export function validateToolArguments(schema: JsonSchema | undefined, args: Record<string, unknown>): string[] {
  const issues: string[] = [];
  if (!schema || typeof schema !== 'object') return issues;
  const properties = schema.properties ?? {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (!(key in args) || args[key] === undefined) issues.push(`Missing required argument "${key}"`);
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = properties[key];
    if (!prop) {
      if (schema.additionalProperties === false) issues.push(`Unexpected argument "${key}"`);
      continue;
    }
    const type = prop.type;
    if (typeof type === 'string' && value !== null && value !== undefined) {
      const ok =
        type === 'array'
          ? Array.isArray(value)
          : type === 'object'
            ? typeof value === 'object' && !Array.isArray(value)
            : type === 'integer'
              ? typeof value === 'number' && Number.isInteger(value)
              : type === 'number'
                ? typeof value === 'number' && Number.isFinite(value)
                : typeof value === type;
      if (!ok) issues.push(`Argument "${key}" should be of type ${type}`);
    }
    if (Array.isArray(prop.enum) && !prop.enum.includes(value)) {
      issues.push(`Argument "${key}" must be one of: ${prop.enum.map((v) => JSON.stringify(v)).join(', ')}`);
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// PromptAgent â€” the shared system-prompt + text-tool loop
// ---------------------------------------------------------------------------

/**
 * Drives any `ProviderConversation` with a system prompt and/or tool
 * definitions that the underlying web chat does not natively support.
 *
 * Strategy:
 *  - The first message of a conversation is prefixed with a
 *    `<system_instructions>` block (system prompt + tool protocol).
 *  - If the system prompt / tools change later, a `<system_update>` block is
 *    prepended to the next user message.
 *  - The model emits `<tool_call>{...}</tool_call>` blocks; the agent parses
 *    them, executes local handlers, and sends back `<tool_result>` blocks as a
 *    user-role message until the model produces a final answer.
 */
export class PromptAgent {
  readonly conversation: ProviderConversation;
  private stateStore?: AgentStateStore;

  constructor(conversation: ProviderConversation, stateStore?: AgentStateStore) {
    this.conversation = conversation;
    this.stateStore = stateStore;
  }

  get sessionId(): string {
    return this.conversation.sessionId;
  }

  async run(userText: string, options: AgentRunOptions = {}): Promise<AgentRunResult> {
    if (typeof userText !== 'string' || userText.trim().length === 0) {
      throw new Error('User message must be a non-empty string');
    }
    const system = (options.system ?? '').trim();
    const tools = cleanTools(options.tools);
    const toolsByName = new Map(tools.map((t) => [t.name, t]));
    const handlers = options.handlers ?? {};
    const maxSteps = Math.max(1, Math.min(20, options.maxSteps ?? 6));
    const emit = (event: AgentEvent) => options.onEvent?.(event);

    const signature = instructionsSignature(system, tools);
    const hasInstructions = signature !== 'none';
    const useState = options.useState !== false && Boolean(this.stateStore);
    const previous = useState ? this.stateStore!.load(this.conversation.sessionId) : null;

    let firstPrompt = userText;
    if (hasInstructions) {
      if (!previous?.initialized) {
        firstPrompt = buildBootstrapPrompt({ system, tools, userText });
      } else if (previous.signature !== signature) {
        const update = buildSystemUpdate(system, tools);
        firstPrompt = prependSystemUpdate(update, userText);
      }
    }

    const steps: AgentToolStep[] = [];
    let totalModelCalls = 0;
    let finalText = '';
    let finalThinking = '';
    let title: string | null | undefined;
    let aborted = false;

    const persistState = (initialized: boolean, sig: string) => {
      if (!useState) return;
      this.stateStore!.save(this.conversation.sessionId, { signature: sig, initialized });
    };

    let prompt = firstPrompt;
    let isFirst = true;

    for (let stepIndex = 0; stepIndex < maxSteps; stepIndex++) {
      const step = stepIndex + 1;
      emit({ type: 'model_start', step, prompt });
      totalModelCalls++;

      let result;
      try {
        result = await this.conversation.send(prompt, {
          signal: options.signal,
          fileIds: isFirst ? options.fileIds : undefined,
          onDelta: (delta) => {
            emit({
              type: 'delta',
              step,
              thinkingDelta: delta.thinkingDelta,
              contentDelta: delta.contentDelta,
              thinking: delta.thinking,
              content: delta.content,
            });
          },
          onMeta: (meta) => emit({ type: 'meta', step, meta }),
        });
      } catch (error) {
        if ((error as any)?.name === 'AbortError') {
          aborted = true;
          break;
        }
        throw error;
      }

      // The send succeeded, so the instructions were delivered.
      if (isFirst && hasInstructions) {
        persistState(true, signature);
      } else if (isFirst && !hasInstructions && useState && !previous?.initialized) {
        // Plain chat: nothing to persist except avoiding future surprises.
        persistState(true, 'none');
      }
      isFirst = false;

      finalText = result.text ?? '';
      finalThinking = result.thinking ?? '';
      if (result.title !== undefined) title = result.title;
      emit({
        type: 'model_done',
        step,
        text: finalText,
        thinking: finalThinking,
        messageId: result.messageId ?? null,
        title: result.title ?? null,
      });

      const parsed = parseToolCalls(finalText);
      if (parsed.foundToolSyntax && parsed.calls.length === 0 && parsed.errors.length > 0) {
        emit({ type: 'tool_parse_error', step, errors: parsed.errors });
        steps.push({
          step,
          assistantText: finalText,
          thinking: finalThinking,
          toolCalls: [],
          toolResults: [],
          messageId: typeof result.messageId === 'number' ? result.messageId : null,
        });
        if (step >= maxSteps) break;
        const details = parsed.errors.map((e) => `- ${e.error}`).join('\n');
        prompt =
          `Your previous reply contained malformed tool call syntax:\n${details}\n\n` +
          'Please reply again with either ONE valid <tool_call>{"name":"...","arguments":{...}}</tool_call> block (and nothing else), or a normal answer without any tool call tags.';
        continue;
      }

      if (parsed.calls.length === 0) {
        // Final answer. (Steps array contains only steps that invoked/malformed tools.)
        break;
      }

      emit({ type: 'tool_call', step, calls: parsed.calls });

      // Execute tools in order.
      const toolResults: ToolResult[] = [];
      for (const call of parsed.calls) {
        const toolResult = await executeToolCall(call, toolsByName, handlers);
        toolResults.push(toolResult);
        emit({ type: 'tool_result', step, result: toolResult });
      }

      steps.push({
        step,
        assistantText: finalText,
        thinking: finalThinking,
        toolCalls: parsed.calls,
        toolResults,
        messageId: typeof result.messageId === 'number' ? result.messageId : null,
      });

      if (step >= maxSteps) break;
      prompt = formatToolResults(toolResults);
    }

    return {
      sessionId: this.conversation.sessionId,
      finalText,
      finalThinking,
      steps,
      totalModelCalls,
      title: title ?? null,
      aborted,
    };
  }
}

async function executeToolCall(
  call: ToolCall,
  toolsByName: Map<string, ToolDefinition>,
  handlers: ToolHandlerMap,
): Promise<ToolResult> {
  const definition = toolsByName.get(call.name);
  if (!definition) {
    return {
      callId: call.id,
      name: call.name,
      ok: false,
      error: `Tool "${call.name}" is not defined. Available tools: ${[...toolsByName.keys()].join(', ') || '(none)'}`,
    };
  }
  const issues = validateToolArguments(definition.parameters, call.arguments);
  if (issues.length > 0) {
    return {
      callId: call.id,
      name: call.name,
      ok: false,
      error: `Invalid arguments: ${issues.join('; ')}`,
    };
  }
  const handler = handlers[call.name];
  if (typeof handler === 'function') {
    try {
      const value = await handler(call.arguments);
      return { callId: call.id, name: call.name, ok: true, result: value ?? null };
    } catch (error: any) {
      return {
        callId: call.id,
        name: call.name,
        ok: false,
        error: String(error?.message ?? error),
      };
    }
  }
  // Non-standard extension used by the GUI experiments: fixed mock results.
  if (definition.mock_result !== undefined) {
    return { callId: call.id, name: call.name, ok: true, result: definition.mock_result };
  }
  return {
    callId: call.id,
    name: call.name,
    ok: false,
    error: `No handler is registered for tool "${call.name}"`,
  };
}
