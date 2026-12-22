import type { JsonSchema, ToolCall, ToolDefinition, ToolResult } from './types.js';

/**
 * Prompt-injected tool protocol for web chats that have no native custom-tool
 * API (DeepSeek web and ChatGPT web).
 *
 * The model is instructed to emit:
 *   <tool_call>{"name":"calculator","arguments":{"expression":"17*23"}}</tool_call>
 *
 * Tool results are sent back as user-role text wrapped in <tool_result> tags.
 */

export const TOOL_CALL_OPEN = '<tool_call>';
export const TOOL_CALL_CLOSE = '</tool_call>';

/**
 * DeepSeek's native DSML tool-call syntax. The web model may emit this instead
 * of the prompt-injected JSON protocol, e.g.:
 *   <｜｜DSML｜｜ calls>
 *   <｜｜DSML｜｜ invoke name="write">
 *   <｜｜DSML｜｜ parameter name="path" string="true">notes.txt</｜｜DSML｜｜ parameter>
 *   </｜｜DSML｜｜ invoke>
 *   </｜｜DSML｜｜ calls>
 * Both forms are accepted by the parser and hidden from visible output.
 */
export const DSML_TAG_PREFIX_SOURCE = '<[\\uFF5C|]{1,2}DSML[\\uFF5C|]{1,2}\\s*';
export const DSML_CALLS_OPEN_RE = new RegExp(`${DSML_TAG_PREFIX_SOURCE}calls\\s*>`, 'i');
export const DSML_CALLS_CLOSE_RE = new RegExp(`</[\\uFF5C|]{1,2}DSML[\\uFF5C|]{1,2}\\s*calls\\s*>`, 'i');
const DSML_INVOKE_OPEN_SOURCE = `${DSML_TAG_PREFIX_SOURCE}invoke\\b([^>]*)>`;
const DSML_INVOKE_CLOSE_RE = new RegExp(`</[\\uFF5C|]{1,2}DSML[\\uFF5C|]{1,2}\\s*invoke\\s*>`, 'i');
const DSML_PARAM_OPEN_SOURCE = `${DSML_TAG_PREFIX_SOURCE}parameter\\b([^>]*)>`;
const DSML_PARAM_CLOSE_RE = new RegExp(`</[\\uFF5C|]{1,2}DSML[\\uFF5C|]{1,2}\\s*parameter\\s*>`, 'i');
function isDsmlOpenPrefix(suffix: string): boolean {
  if (!suffix.startsWith('<')) return false;
  const rest = suffix.slice(1);
  if (!rest) return true;
  const bars = /^[\uFF5C|]{1,2}/.exec(rest);
  if (!bars) return false;
  const afterBars = rest.slice(bars[0].length);
  if (!afterBars) return true;
  const keyword = afterBars.toUpperCase();
  if (keyword.length <= 4) return 'DSML'.startsWith(keyword);
  if (!keyword.startsWith('DSML')) return false;
  let tail = afterBars.slice(4);
  if (!tail) return true;
  const closingBars = /^[\uFF5C|]{1,2}/.exec(tail);
  if (!closingBars) return false;
  tail = tail.slice(closingBars[0].length);
  if (!tail) return true;
  tail = tail.replace(/^\s+/, '');
  if (!tail) return true;
  const action = tail.toLowerCase();
  if (action.length <= 5) return 'calls'.startsWith(action);
  if (!action.startsWith('calls')) return false;
  tail = action.slice(5).replace(/^\s+/, '');
  return !tail || tail === '>';
}

/** Find the next tool-syntax opener (JSON `<tool_call>` or DSML `calls`). */
export function findToolSyntaxOpen(
  text: string,
  from = 0,
): { index: number; kind: 'tool_call' | 'dsml' } | null {
  const jsonIndex = text.toLowerCase().indexOf(TOOL_CALL_OPEN, from);
  const dsmlRe = new RegExp(DSML_CALLS_OPEN_RE.source, 'gi');
  dsmlRe.lastIndex = Math.max(0, from);
  const dsmlMatch = dsmlRe.exec(text);
  const dsmlIndex = dsmlMatch ? dsmlMatch.index : -1;
  if (jsonIndex === -1 && dsmlIndex === -1) return null;
  if (dsmlIndex === -1 || (jsonIndex !== -1 && jsonIndex <= dsmlIndex)) {
    return { index: jsonIndex, kind: 'tool_call' };
  }
  return { index: dsmlIndex, kind: 'dsml' };
}

/** Find the DSML `</... calls>` closer at or after `from`. */
export function findDsmlCallsClose(text: string, from = 0): { index: number; end: number } | null {
  const re = new RegExp(DSML_CALLS_CLOSE_RE.source, 'gi');
  re.lastIndex = Math.max(0, from);
  const match = re.exec(text);
  return match ? { index: match.index, end: match.index + match[0].length } : null;
}

/**
 * Length of the longest suffix of `text` that could still grow into a tool
 * syntax opener. Used to hold back partial markers while streaming.
 */
export function partialToolSyntaxLength(text: string): number {
  if (!text) return 0;
  const tail = text.slice(-24);
  const marker = TOOL_CALL_OPEN;
  const lowerTail = tail.toLowerCase();
  let held = 0;
  for (let length = Math.min(marker.length - 1, tail.length); length > 0; length--) {
    if (marker.startsWith(lowerTail.slice(-length))) {
      held = length;
      break;
    }
  }
  for (let length = Math.min(tail.length, 24); length > held; length--) {
    if (isDsmlOpenPrefix(tail.slice(-length))) {
      held = length;
      break;
    }
  }
  return held;
}
export const TOOL_RESULT_OPEN = '<tool_result';
export const SYSTEM_INSTRUCTIONS_OPEN = '<system_instructions>';
export const SYSTEM_INSTRUCTIONS_CLOSE = '</system_instructions>';
export const SYSTEM_UPDATE_OPEN = '<system_update>';
export const SYSTEM_UPDATE_CLOSE = '</system_update>';
export const USER_MESSAGE_OPEN = '<user_message>';
export const USER_MESSAGE_CLOSE = '</user_message>';

export const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful AI assistant accessed through an automated chat bridge. Be accurate, direct, and concise unless the user asks for more detail. When tools are available, use them when they genuinely help and never fabricate tool results.';

const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface ToolCallParseError {
  raw: string;
  error: string;
}

export interface ParseToolCallsResult {
  calls: ToolCall[];
  errors: ToolCallParseError[];
  /** True when at least one <tool_call> tag / fenced tool_call block was found. */
  foundToolSyntax: boolean;
}

export function validateToolDefinition(tool: unknown): string[] {
  const issues: string[] = [];
  if (!tool || typeof tool !== 'object') return ['Tool definition must be an object'];
  const t = tool as Record<string, unknown>;
  if (typeof t.name !== 'string' || !TOOL_NAME_RE.test(t.name)) {
    issues.push('name must match /^[a-zA-Z0-9_-]{1,64}$/');
  }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) {
    issues.push('description must be a non-empty string');
  }
  if (!t.parameters || typeof t.parameters !== 'object' || Array.isArray(t.parameters)) {
    issues.push('parameters must be a JSON Schema object');
  } else if ((t.parameters as JsonSchema).type && (t.parameters as JsonSchema).type !== 'object') {
    issues.push('parameters.type must be "object"');
  }
  return issues;
}

/** Strip bridge-only fields (like mock_result) before showing tools to the model. */
export function sanitizeToolForPrompt(tool: ToolDefinition): Pick<ToolDefinition, 'name' | 'description' | 'parameters'> {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters ?? { type: 'object', properties: {} },
  };
}

/** Build the inner text that defines tools + rules for the model. */
export function buildToolInstructions(tools: ToolDefinition[]): string {
  if (!tools || tools.length === 0) return '';
  const definitions = tools.map((tool) => {
    const clean = sanitizeToolForPrompt(tool);
    return [
      `- ${clean.name}: ${clean.description.replace(/\s+/g, ' ').trim()}`,
      `  parameters: ${JSON.stringify(clean.parameters)}`,
    ].join('\n');
  });

  return [
    '[TOOL PROTOCOL â€” VERY IMPORTANT]',
    'You can call the tools listed below. To call a tool, output ONLY one or more blocks in this exact format and nothing else:',
    `${TOOL_CALL_OPEN}{"name":"tool_name","arguments":{ ... }}${TOOL_CALL_CLOSE}`,
    '',
    'Rules:',
    '1. Use only the tools listed below. Never invent tools or arguments.',
    '2. "arguments" must be a JSON object that matches the tool parameters schema.',
    '3. You may emit several <tool_call> blocks in one reply to call multiple tools.',
    '4. When you emit tool call blocks, STOP writing immediately after the last block and wait. The tool results will be sent to you inside <tool_result> blocks.',
    '5. Never fabricate tool results. Use the real results you receive to decide your next step.',
    '6. If no tool is needed, or after you have enough information, answer the user normally WITHOUT any <tool_call> block.',
    '',
    '[AVAILABLE TOOLS]',
    ...definitions,
    '[END OF TOOL PROTOCOL]',
  ].join('\n');
}

/** Build the full `<system_instructions>` block (system prompt + tool protocol). */
export function buildSystemInstructions(system?: string, tools: ToolDefinition[] = [], defaultPrompt = DEFAULT_SYSTEM_PROMPT): string {
  const systemText = (system ?? '').trim() || (tools.length > 0 ? defaultPrompt : '');
  const toolInstructions = buildToolInstructions(tools);
  const sections: string[] = [];
  if (systemText) {
    sections.push('[SYSTEM PROMPT]\n' + systemText);
  }
  if (toolInstructions) sections.push(toolInstructions);
  if (sections.length === 0) return '';
  return `${SYSTEM_INSTRUCTIONS_OPEN}\n${sections.join('\n\n')}\n${SYSTEM_INSTRUCTIONS_CLOSE}`;
}

export function buildBootstrapPrompt(params: { system?: string; tools?: ToolDefinition[]; userText: string }): string {
  const instructions = buildSystemInstructions(params.system, params.tools ?? []);
  if (!instructions) return params.userText;
  return `${instructions}\n\n${USER_MESSAGE_OPEN}\n${params.userText}\n${USER_MESSAGE_CLOSE}`;
}

export function buildSystemUpdate(system?: string, tools: ToolDefinition[] = []): string {
  const instructions = buildSystemInstructions(system, tools);
  if (!instructions) return '';
  const inner = instructions
    .replace(/^<system_instructions>\s*/, '')
    .replace(/\s*<\/system_instructions>$/, '');
  return `${SYSTEM_UPDATE_OPEN}\n${inner}\n${SYSTEM_UPDATE_CLOSE}`;
}

/** Format tool results as a user-role message the model can understand. */
export function formatToolResults(results: ToolResult[]): string {
  return results
    .map((result) => {
      const payload = result.ok
        ? JSON.stringify({ ok: true, result: result.result ?? null })
        : JSON.stringify({ ok: false, error: result.error || 'Tool execution failed' });
      const safeName = String(result.name || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeId = String(result.callId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
      return `<tool_result name="${safeName}" call_id="${safeId}" ok="${result.ok ? 'true' : 'false'}">\n${payload}\n</tool_result>`;
    })
    .join('\n');
}

/** Wrap arbitrary user text with an updated system/tool instruction block. */
export function prependSystemUpdate(updateBlock: string, userText: string): string {
  if (!updateBlock) return userText;
  return `${updateBlock}\n\n${USER_MESSAGE_OPEN}\n${userText}\n${USER_MESSAGE_CLOSE}`;
}

/** Return a preview of the exact prompt that will bootstrap a new conversation. */
export function previewToolPrompt(params: { system?: string; tools?: ToolDefinition[]; sampleUserText?: string }): string {
  const sample = params.sampleUserText ?? 'Hello! What can you do?';
  return buildBootstrapPrompt({ system: params.system, tools: params.tools ?? [], userText: sample });
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function stripCodeFences(input: string): string {
  let text = input.trim();
  // Remove an outer ```json ... ``` or ``` ... ``` fence.
  const fenceMatch = text.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/);
  if (fenceMatch) text = fenceMatch[1].trim();
  return text;
}

/** Extract the first balanced JSON object/array from text. */
function extractFirstJsonValue(text: string): string | null {
  const start = text.search(/[\[{]/);
  if (start === -1) return null;
  const opener = text[start];
  const closer = opener === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === opener) depth++;
    else if (ch === closer) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function coerceArguments(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  return null;
}

function expandParsedToolValue(value: any, raw: string): { calls: Array<{ name: string; arguments: Record<string, unknown> }>; errors: string[] } {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const errors: string[] = [];

  const handleSingle = (entry: any) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`Tool call must be a JSON object: ${raw.slice(0, 160)}`);
      return;
    }
    const name = entry.name ?? entry.tool ?? entry.tool_name;
    const rawArgs = entry.arguments ?? entry.args ?? entry.parameters ?? entry.input;
    if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
      errors.push(`Tool call is missing a valid "name": ${raw.slice(0, 160)}`);
      return;
    }
    const args = coerceArguments(rawArgs);
    if (args === null) {
      errors.push(`Tool call "${name}" has arguments that are not a JSON object`);
      return;
    }
    calls.push({ name, arguments: args });
  };

  if (Array.isArray(value)) {
    for (const entry of value) handleSingle(entry);
  } else if (value && typeof value === 'object' && Array.isArray((value as any).tool_calls)) {
    for (const entry of (value as any).tool_calls) handleSingle(entry);
  } else if (value && typeof value === 'object' && Array.isArray((value as any).calls)) {
    for (const entry of (value as any).calls) handleSingle(entry);
  } else {
    handleSingle(value);
  }

  return { calls, errors };
}

function parseDsmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    attrs[match[1]!] = match[2] ?? match[3] ?? '';
  }
  return attrs;
}

function coerceDsmlParameterValue(raw: string, stringAttr: string | undefined): unknown {
  if (stringAttr === 'true') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return stringAttr === 'false' ? null : '';
  if (stringAttr === 'false' || stringAttr === undefined) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Not JSON; fall back to the raw text.
    }
  }
  return raw;
}

/** Parse DeepSeek DSML `<... invoke>` blocks into prompt-protocol calls. */
function parseDsmlInvokes(
  text: string,
  rawForErrors: string,
): { calls: Array<{ name: string; arguments: Record<string, unknown> }>; errors: string[] } {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const errors: string[] = [];
  const invokeOpenRe = new RegExp(DSML_INVOKE_OPEN_SOURCE, 'gi');
  let invoke: RegExpExecArray | null;
  while ((invoke = invokeOpenRe.exec(text)) !== null) {
    const invokeTag = invoke[0];
    const attrs = parseDsmlAttributes(invoke[1] ?? '');
    const name = (attrs.name ?? '').trim();
    const selfClosing = /\/\s*>$/.test(invokeTag);
    let inner = '';
    let nextIndex = invokeOpenRe.lastIndex;
    if (!selfClosing) {
      const rest = text.slice(invokeOpenRe.lastIndex);
      const close = DSML_INVOKE_CLOSE_RE.exec(rest);
      if (close) {
        inner = rest.slice(0, close.index);
        nextIndex = invokeOpenRe.lastIndex + close.index + close[0].length;
      } else {
        // Truncated stream: use whatever remains so complete parameters still work.
        inner = rest;
        nextIndex = text.length;
      }
    }
    invokeOpenRe.lastIndex = nextIndex;

    if (!TOOL_NAME_RE.test(name)) {
      errors.push(`Tool call is missing a valid "name": ${rawForErrors.slice(0, 160)}`);
      continue;
    }

    const args: Record<string, unknown> = {};
    const paramOpenRe = new RegExp(DSML_PARAM_OPEN_SOURCE, 'gi');
    let param: RegExpExecArray | null;
    while ((param = paramOpenRe.exec(inner)) !== null) {
      const paramTag = param[0];
      const paramAttrs = parseDsmlAttributes(param[1] ?? '');
      const paramName = (paramAttrs.name ?? '').trim();
      const paramSelfClosing = /\/\s*>$/.test(paramTag);
      let valueRaw = '';
      if (!paramSelfClosing) {
        const rest = inner.slice(paramOpenRe.lastIndex);
        const close = DSML_PARAM_CLOSE_RE.exec(rest);
        if (close) {
          valueRaw = rest.slice(0, close.index);
          paramOpenRe.lastIndex += close.index + close[0].length;
        } else {
          valueRaw = rest;
          paramOpenRe.lastIndex = inner.length;
        }
      }
      if (!paramName) continue;
      args[paramName] = coerceDsmlParameterValue(valueRaw, paramAttrs.string);
    }
    calls.push({ name, arguments: args });
  }
  return { calls, errors };
}

/**
 * Parse tool calls from an assistant message.
 * Accepts `<tool_call>...</tool_call>` blocks, DeepSeek native DSML
 * `<｜｜DSML｜｜ calls>` blocks, and (as a fallback) fenced
 * ` ```tool_call ` blocks. Malformed blocks are reported in `errors`.
 */
export function parseToolCalls(text: string): ParseToolCallsResult {
  const calls: ToolCall[] = [];
  const errors: ToolCallParseError[] = [];
  if (typeof text !== 'string' || text.trim().length === 0) {
    return { calls, errors, foundToolSyntax: false };
  }

  const blocks: Array<{ raw: string; body: string; dsml?: boolean }> = [];
  const closedTagRe = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let match: RegExpExecArray | null;
  let foundToolSyntax = false;
  let coveredByClosedTag = false;

  while ((match = closedTagRe.exec(text)) !== null) {
    foundToolSyntax = true;
    blocks.push({ raw: match[0], body: match[1] });
  }

  // Handle an unclosed <tool_call> at the end of a message (common model mistake).
  for (const tagMatch of text.matchAll(/<tool_call>/gi)) {
    const openIndex = tagMatch.index ?? 0;
    const closeIndex = text.toLowerCase().indexOf('</tool_call>', openIndex);
    if (closeIndex === -1) {
      foundToolSyntax = true;
      const trailing = text.slice(openIndex + TOOL_CALL_OPEN.length).trim();
      const jsonText = extractFirstJsonValue(trailing) ?? trailing;
      blocks.push({ raw: text.slice(openIndex), body: jsonText });
    }
  }
  // Remove duplicates: if there are complete tags, ignore the unclosed fallback that overlaps them.
  if (blocks.length > 0) coveredByClosedTag = true;

  // DeepSeek native DSML blocks.
  const dsmlOpenRe = new RegExp(DSML_CALLS_OPEN_RE.source, 'gi');
  let dsmlMatch: RegExpExecArray | null;
  let sawDsml = false;
  while ((dsmlMatch = dsmlOpenRe.exec(text)) !== null) {
    sawDsml = true;
    foundToolSyntax = true;
    const close = findDsmlCallsClose(text, dsmlMatch.index + dsmlMatch[0].length);
    if (close) {
      blocks.push({
        raw: text.slice(dsmlMatch.index, close.end),
        body: text.slice(dsmlMatch.index + dsmlMatch[0].length, close.index),
        dsml: true,
      });
      dsmlOpenRe.lastIndex = close.end;
    } else {
      const raw = text.slice(dsmlMatch.index);
      blocks.push({ raw, body: raw.slice(dsmlMatch[0].length), dsml: true });
      break;
    }
  }
  if (!sawDsml && new RegExp(DSML_INVOKE_OPEN_SOURCE, 'i').test(text)) {
    sawDsml = true;
    foundToolSyntax = true;
    blocks.push({ raw: text, body: text, dsml: true });
  }

  if (!foundToolSyntax) {
    // Fallback 1: fenced ```tool_call ... ``` blocks.
    const fenceRe = /```tool_call\s*\n?([\s\S]*?)```/gi;
    while ((match = fenceRe.exec(text)) !== null) {
      foundToolSyntax = true;
      blocks.push({ raw: match[0], body: match[1] });
    }
    // Fallback 2: a fenced JSON block containing {"tool_calls":[...]}.
    if (!foundToolSyntax) {
      const jsonFenceRe = /```json\s*\n?([\s\S]*?)```/gi;
      while ((match = jsonFenceRe.exec(text)) !== null) {
        try {
          const parsed = JSON.parse(match[1].trim());
          if (parsed && Array.isArray(parsed.tool_calls)) {
            foundToolSyntax = true;
            blocks.push({ raw: match[0], body: match[1] });
          }
        } catch {
          // not a tool call fence
        }
      }
    }
  }
  void coveredByClosedTag;
  void sawDsml;

  let callIndex = 0;
  for (const block of blocks) {
    if (block.dsml) {
      const expanded = parseDsmlInvokes(block.body, block.raw);
      for (const call of expanded.calls) {
        callIndex++;
        calls.push({
          id: `call_${callIndex}`,
          name: call.name,
          arguments: call.arguments,
          raw: block.raw,
        });
      }
      for (const error of expanded.errors) errors.push({ raw: block.raw, error });
      continue;
    }
    const cleaned = stripCodeFences(block.body);
    let parsed: any = null;
    let parseError: unknown = null;
    try {
      parsed = JSON.parse(cleaned);
    } catch (error) {
      parseError = error;
    }
    if (parsed === null) {
      const extracted = extractFirstJsonValue(cleaned);
      if (extracted) {
        try {
          parsed = JSON.parse(extracted);
          parseError = null;
        } catch (error) {
          parseError = error;
        }
      }
    }
    if (parsed === null) {
      errors.push({ raw: block.raw, error: `Invalid JSON in tool call: ${(parseError as Error)?.message ?? 'parse failed'}` });
      continue;
    }
    const expanded = expandParsedToolValue(parsed, block.raw);
    for (const call of expanded.calls) {
      callIndex++;
      calls.push({
        id: `call_${callIndex}`,
        name: call.name,
        arguments: call.arguments,
        raw: block.raw,
      });
    }
    for (const error of expanded.errors) errors.push({ raw: block.raw, error });
  }

  return { calls, errors, foundToolSyntax };
}

/**
 * Remove tool protocol artifacts from text for display purposes (e.g. when
 * rendering web history in a UI).
 */
export function stripProtocolMarkup(text: string): string {
  if (typeof text !== 'string') return '';
  let output = text;
  // Remove leading full system/bootstrap block from first turn display.
  output = output.replace(/<system_instructions>[\s\S]*?<\/system_instructions>\s*/gi, '');
  output = output.replace(/<system_update>[\s\S]*?<\/system_update>\s*/gi, '');
  output = output.replace(/<user_message>\s*([\s\S]*?)\s*<\/user_message>/gi, '$1');
  return output.trim();
}
