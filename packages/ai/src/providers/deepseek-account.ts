import { Cause, Effect, Queue, Schema, Stream } from "effect"
import { Auth } from "../route/auth.js"
import { Route } from "../route/client.js"
import { Endpoint } from "../route/endpoint.js"
import { Protocol } from "../route/protocol.js"
import type { Transport } from "../route/transport/index.js"
import {
  AIError,
  AuthenticationError,
  ContentPolicyError,
  GenerationOptions,
  HttpOptions,
  InvalidProviderOutputError,
  InvalidRequestError,
  LLMEvent,
  ProviderConfigurationError,
  ProviderID,
  ProviderInternalError,
  ProviderOptions,
  RateLimitError,
  type LLMRequest,
  type Message,
  type ToolResultPart,
} from "../schema/index.js"
import type * as ProviderPackage from "../provider-package.js"
import { DeepSeekClient, DeepSeekAuthMissingError, normalizeToken, tokenFingerprint } from "./deepseek-account/client.js"
import {
  DeepSeekApiError,
  DeepSeekError,
  DeepSeekMutedError,
  isAbortError,
  isAuthError,
  isChallengeError,
  isMutedError,
  isMuteStateActive,
  parseMuteState,
} from "./deepseek-account/errors.js"
import {
  buildBootstrapPrompt,
  buildSystemUpdate,
  findDsmlCallsClose,
  findToolSyntaxOpen,
  formatToolResults,
  parseToolCalls,
  partialToolSyntaxLength,
  TOOL_CALL_CLOSE,
  prependSystemUpdate,
} from "./deepseek-account/tools.js"
import { instructionsSignature } from "./deepseek-account/agent-core.js"
import { isDeviceReported, markDeviceReported } from "./deepseek-account/pacing.js"
import type {
  ChatCompletionOptions,
  CompletionResult,
  DeepSeekStreamEvent,
  ToolCall,
  ToolDefinition,
  ToolResult,
} from "./deepseek-account/types.js"

export const id = ProviderID.make("deepseek-account")
export const DEFAULT_BASE_URL = "https://chat.deepseek.com"

/** Stable markers used by Core and the UI to recognize account failures without string matching on prose. */
export const LOGIN_REQUIRED_MARKER = "DEEPSEEK_LOGIN_REQUIRED"
export const CAPTCHA_REQUIRED_MARKER = "DEEPSEEK_CAPTCHA_REQUIRED"
export const MUTED_MARKER = "DEEPSEEK_ACCOUNT_MUTED"
export const INSTRUCTIONS_REFRESH_TOKENS = 200_000

export type Settings = ProviderPackage.Settings & {
  readonly apiKey?: string
  readonly token?: string
  readonly baseURL?: string
  readonly deviceId?: string
  readonly did?: string
  readonly shumeiDeviceId?: string | null
  readonly settingsJwt?: string
  readonly cookies?: string
  readonly locale?: string
  readonly clientVersion?: string
  readonly timezoneOffsetSeconds?: number
  readonly userAgent?: string
  readonly thinking?: boolean
  readonly search?: boolean
  readonly modelType?: string
  /** End of a persisted DeepSeek temporary mute (epoch ms); requests fail fast while it is in the future. */
  readonly muteUntil?: number
}

export interface AccountConfig {
  readonly token?: string
  readonly baseURL?: string
  readonly deviceId?: string
  readonly did?: string
  readonly shumeiDeviceId?: string | null
  readonly settingsJwt?: string
  readonly cookies?: string
  readonly locale?: string
  readonly clientVersion?: string
  readonly timezoneOffsetSeconds?: number
  readonly userAgent?: string
  readonly thinking?: boolean
  readonly search?: boolean
  readonly modelType?: string
  readonly muteUntil?: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, unknown>>
  readonly generation?: GenerationOptions.Input
  readonly providerOptions?: ProviderOptions
  readonly http?: HttpOptions.Input
}

// ---------------------------------------------------------------------------
// Per-app-session remote mapping (shared with the Core plugin for persistence)
// ---------------------------------------------------------------------------

export interface DeepSeekAccountMapping {
  readonly remoteSessionId?: string
  readonly parentMessageId?: number | null
  readonly signature?: string
  readonly initialized?: boolean
  readonly sentUpTo?: number
  readonly tokensSinceRefresh?: number
  readonly lastCompactionKey?: string
  readonly title?: string | null
  readonly updatedAt?: number
  readonly modelID?: string
}

export type DeepSeekAccountDiagnosticFields = Readonly<
  Record<string, string | number | boolean | null | undefined>
>

export type DeepSeekAccountEvent =
  | { readonly type: "mapping"; readonly sessionID: string; readonly mapping: DeepSeekAccountMapping | undefined }
  | { readonly type: "title"; readonly sessionID: string; readonly title: string }
  | {
      readonly type: "session-update"
      readonly sessionID: string
      readonly settingsJwt?: string
      readonly token?: string
      readonly muteUntil?: number | null
    }
  | { readonly type: "captcha"; readonly sessionID: string; readonly message: string }
  | { readonly type: "login-required"; readonly sessionID: string; readonly message: string }
  | { readonly type: "muted"; readonly sessionID: string; readonly message: string; readonly muteUntil?: number }
  | {
      readonly type: "diagnostic"
      readonly level: "info" | "warn"
      readonly event: string
      readonly sessionID?: string
      readonly fields?: DeepSeekAccountDiagnosticFields
    }

const mappings = new Map<string, DeepSeekAccountMapping>()
const listeners = new Set<(event: DeepSeekAccountEvent) => void>()

export function getDeepSeekAccountMapping(sessionID: string): DeepSeekAccountMapping | undefined {
  return mappings.get(sessionID)
}

export function setDeepSeekAccountMapping(sessionID: string, mapping: DeepSeekAccountMapping | undefined) {
  if (mapping === undefined) mappings.delete(sessionID)
  else mappings.set(sessionID, mapping)
}

export function clearDeepSeekAccountMapping(sessionID: string) {
  if (!mappings.delete(sessionID)) return
  emit({ type: "mapping", sessionID, mapping: undefined })
}

export function onDeepSeekAccountEvent(listener: (event: DeepSeekAccountEvent) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function emit(event: DeepSeekAccountEvent) {
  for (const listener of listeners) {
    try {
      listener(event)
    } catch {
      // A listener must never break a model call.
    }
  }
}

function commitMapping(sessionID: string, mapping: DeepSeekAccountMapping) {
  mappings.set(sessionID, mapping)
  emit({ type: "mapping", sessionID, mapping })
}

/**
 * Secret-free lifecycle diagnostics surfaced through the Core plugin log.
 * Never pass tokens, cookies, JWTs, prompts, or response bodies here.
 */
function diag(
  level: "info" | "warn",
  event: string,
  fields: DeepSeekAccountDiagnosticFields = {},
  sessionID?: string,
) {
  emit({ type: "diagnostic", level, event, ...(sessionID ? { sessionID } : {}), fields })
}

function redactDiagnosticText(value: unknown, maxLength = 240): string | null {
  if (typeof value !== "string") return null
  const normalized = value.replace(/\s+/g, " ").trim()
  if (!normalized) return null
  const redacted = normalized
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/[A-Za-z0-9._~+/=-]{40,}/g, "<redacted>")
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted
}

function errorDiagnosticFields(error: unknown): DeepSeekAccountDiagnosticFields {
  if (error instanceof DeepSeekError) {
    const details = error.details as
      | {
          hint?: { type?: unknown; content?: unknown; finishReason?: string | null; finish_reason?: string | null }
          result?: CompletionResult
        }
      | undefined
    const hint = details?.hint
    const result = (error as { result?: CompletionResult }).result ?? details?.result
    return {
      error: error.name,
      message: redactDiagnosticText(error.message),
      status: error.status,
      code: error.code,
      bizCode: error.bizCode,
      traceId: error.traceId,
      endpoint: error.endpoint,
      hintType: typeof hint?.type === "string" ? hint.type : undefined,
      hintFinishReason: hint?.finishReason ?? hint?.finish_reason ?? undefined,
      hintContent: redactDiagnosticText(hint?.content),
      responseMessageId: result?.responseMessageId ?? result?.messageId ?? undefined,
    }
  }
  const candidate = error as { name?: unknown; message?: unknown } | null
  return {
    error: typeof candidate?.name === "string" ? candidate.name : "Error",
    message: redactDiagnosticText(typeof candidate?.message === "string" ? candidate.message : String(error)),
  }
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null)
  } catch {
    return String(value)
  }
}

function jsonSchema(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return JSON.parse(JSON.stringify(value)) as Record<string, unknown>
  }
  return { type: "object", properties: {} }
}

interface PromptTool {
  readonly definition: ToolDefinition
  readonly name: string
  readonly namespace?: string
}

function collectTools(request: LLMRequest): PromptTool[] {
  const out: PromptTool[] = []
  const seen = new Set<string>()
  const add = (namespace: string | undefined, tool: { name: string; description: string; inputSchema: unknown }) => {
    const promptName = namespace ? `${namespace}__${tool.name}` : tool.name
    const safe = promptName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)
    if (seen.has(safe)) return
    seen.add(safe)
    out.push({
      name: tool.name,
      ...(namespace ? { namespace } : {}),
      definition: {
        name: safe,
        description: tool.description || tool.name,
        parameters: jsonSchema(tool.inputSchema) as ToolDefinition["parameters"],
      },
    })
  }
  for (const entry of request.tools) {
    if (entry.type === "tool") {
      add(undefined, { name: entry.name, description: entry.description, inputSchema: entry.inputSchema })
      continue
    }
    for (const nested of entry.tools) {
      if (nested.type === "tool") {
        add(entry.name, { name: nested.name, description: nested.description, inputSchema: nested.inputSchema })
      }
    }
  }
  return out
}

function messageText(message: Message): string {
  return message.content
    .flatMap((part) => {
      if (part.type === "text") return [part.text]
      if (part.type === "compaction" && typeof part.text === "string") return [part.text]
      return []
    })
    .join("\n")
}

function isCompactionCheckpoint(message: Message): boolean {
  if (message.role !== "user") return false
  return message.content.some(
    (part) => part.type === "compaction" || (part.type === "text" && part.text.includes("<conversation-checkpoint>")),
  )
}

function lastCompactionIndex(messages: ReadonlyArray<Message>): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isCompactionCheckpoint(messages[index]!)) return index
  }
  return -1
}

/**
 * Core sends baseline instructions in `request.system` and later skill/MCP
 * instruction changes as system-role messages at their chronological position
 * in `request.messages`. DeepSeek web chats only have one instruction channel,
 * so fold every update after `start` into the effective instructions. The
 * rendered deltas already state whether entries are additions, replacements,
 * or removals, and their order is preserved.
 */
export function effectiveSystemInstructions(
  system: string,
  messages: ReadonlyArray<Message>,
  start = 0,
): string {
  const updates: string[] = []
  for (const message of messages.slice(Math.max(0, start))) {
    if (message.role !== "system") continue
    const text = message.content
      .flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text.trim()] : []))
      .join("\n")
      .trim()
    if (text) updates.push(text)
  }
  const base = system.trim()
  if (updates.length === 0) return base
  const block = [
    "[INSTRUCTION UPDATES]",
    "The following updates were issued after the instructions above. Apply them in order; a later update supersedes an earlier one when they conflict.",
    "",
    updates.join("\n\n"),
  ].join("\n")
  return base ? `${base}\n\n${block}` : block
}

function hashText(text: string): string {
  let hash = 2166136261
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`
}

function resultText(value: unknown): string {
  if (typeof value === "string") return value
  return safeJson(value)
}

function toolResultFromPart(part: ToolResultPart): ToolResult {
  const result = part.result
  if (result.type === "error") {
    return { callId: part.id, name: part.name, ok: false, error: resultText(result.value) }
  }
  if (result.type === "json" || result.type === "text") {
    return { callId: part.id, name: part.name, ok: true, result: result.value }
  }
  const content = Array.isArray(result.value) ? result.value : []
  const text = content
    .map((item) => {
      if (item.type === "text") return item.text
      if (item.type === "file") return `[file ${item.name ?? "attachment"}]`
      return safeJson(item)
    })
    .join("\n")
  return { callId: part.id, name: part.name, ok: true, result: text }
}

interface RenderedTranscript {
  readonly text: string
  readonly media: ReadonlyArray<{ media: import("../media.js").Media.Asset; filename?: string }>
  readonly toolResults: ToolResult[]
}

function renderTranscript(messages: ReadonlyArray<Message>, start = 0): RenderedTranscript {
  const lines: string[] = []
  const media: Array<{ media: import("../media.js").Media.Asset; filename?: string }> = []
  const toolResults: ToolResult[] = []
  for (const message of messages.slice(start)) {
    // Instruction updates are folded into the effective system prompt, not rendered as conversation turns.
    if (message.role === "system") continue
    const role = message.role === "assistant" ? "Assistant" : message.role === "tool" ? "Tool" : "User"
    const pieces: string[] = []
    for (const part of message.content) {
      switch (part.type) {
        case "text":
          if (part.text) pieces.push(part.text)
          break
        case "media":
          media.push({ media: part.media, filename: part.filename })
          pieces.push(`[attached ${part.media.kind}: ${part.filename ?? part.media.mediaType}]`)
          break
        case "tool-call":
          pieces.push(`[tool call ${part.name}: ${safeJson(part.input)}]`)
          break
        case "tool-result": {
          const toolResult = toolResultFromPart(part)
          toolResults.push(toolResult)
          pieces.push(`[tool result ${part.name}: ${toolResult.ok ? resultText(toolResult.result) : toolResult.error}]`)
          break
        }
        default:
          break
      }
    }
    const joined = pieces.join("\n").trim()
    if (joined) lines.push(`${role}:\n${joined}`)
  }
  return { text: lines.join("\n\n"), media, toolResults }
}

function approxTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

function headerValue(request: LLMRequest, name: string): string | undefined {
  const headers = request.http?.headers
  if (!headers) return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value
  }
  return undefined
}

function sessionIdOf(request: LLMRequest): string {
  return (
    headerValue(request, "x-opencode-session-id") ??
    headerValue(request, "x-session-id") ??
    request.id ??
    "deepseek-account-default"
  )
}

function requestKind(request: LLMRequest): string {
  return headerValue(request, "x-deepseek-kind") ?? "primary"
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

function formatMuteUntil(muteUntil: number): string {
  const date = new Date(muteUntil)
  if (Number.isNaN(date.getTime())) return `timestamp ${muteUntil}`
  try {
    return new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(date)
  } catch {
    return date.toISOString()
  }
}

export function mapDeepSeekError(error: unknown): AIError {
  if (error instanceof AIError) return error
  const message = error instanceof Error ? error.message : String(error)
  const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : undefined
  const code = (error as { code?: unknown })?.code ?? (error as { bizCode?: unknown })?.bizCode
  const suffix = [code !== undefined ? `code ${String(code)}` : undefined, status !== undefined ? `HTTP ${status}` : undefined]
    .filter(Boolean)
    .join(", ")
  const detailed = suffix ? `${message} (${suffix})` : message

  // Account restrictions are not expired sessions and are never retryable:
  // retrying or signing in again only adds more risk-control pressure.
  if (isMutedError(error)) {
    if (error.restriction === "banned") {
      return new AIError({
        reason: new InvalidRequestError({
          message: `${MUTED_MARKER}: DeepSeek suspended this account (USER_IS_BANNED). Retrying or signing in again will not lift it; sign in with a different DeepSeek account. (${detailed})`,
          cause: error,
        }),
      })
    }
    if (error.restriction === "risk-device") {
      return new AIError({
        reason: new InvalidRequestError({
          message: `${MUTED_MARKER}: DeepSeek flagged this sign-in device (RISK_DEVICE_DETECTED). Wait before trying again and keep using the same DeepSeek login window. (${detailed})`,
          cause: error,
        }),
      })
    }
    const until = typeof error.muteUntil === "number" ? formatMuteUntil(error.muteUntil) : undefined
    const lead = until
      ? `DeepSeek temporarily muted this account until ${until}. Sending messages is paused until then; waiting lifts it automatically, and retrying or signing in again will not remove it.`
      : "DeepSeek temporarily muted this account. Sending messages is paused for now; waiting lifts it automatically, and retrying or signing in again will not remove it."
    return new AIError({
      reason: new InvalidRequestError({
        message: `${MUTED_MARKER}: ${lead} (${detailed})`,
        cause: error,
      }),
    })
  }
  if (isChallengeError(error)) {
    return new AIError({
      reason: new InvalidRequestError({
        message: `${CAPTCHA_REQUIRED_MARKER}: DeepSeek requires a captcha verification. Complete the captcha in the DeepSeek window and then send your message again. (${detailed})`,
        cause: error,
      }),
    })
  }
  if (error instanceof DeepSeekAuthMissingError || isAuthError(error)) {
    return new AIError({
      reason: new AuthenticationError({
        message: `${LOGIN_REQUIRED_MARKER}: Your DeepSeek Account session has expired or is no longer valid. Please log in again to continue. (${detailed})`,
        cause: error,
      }),
    })
  }
  if (status === 429) {
    return new AIError({ reason: new RateLimitError({ message: `DeepSeek Account is rate limiting requests. ${detailed}`, cause: error }) })
  }
  if (status === 402) {
    return new AIError({ reason: new InvalidRequestError({ message: `DeepSeek Account quota or plan restriction. ${detailed}`, cause: error }) })
  }
  if (status !== undefined && status >= 500) {
    return new AIError({
      reason: new ProviderInternalError({ message: `DeepSeek Account is temporarily unavailable. ${detailed}`, cause: error }),
    })
  }
  if (error instanceof DeepSeekApiError) {
    const lowered = message.toLowerCase()
    if (lowered.includes("content filter") || lowered.includes("content_filter")) {
      return new AIError({ reason: new ContentPolicyError({ message: `DeepSeek Account rejected the request. ${detailed}`, cause: error }) })
    }
    return new AIError({
      reason: new InvalidRequestError({ message: `DeepSeek Account request failed: ${detailed}`, cause: error }),
    })
  }
  return new AIError({
    reason: new ProviderInternalError({ message: `DeepSeek Account request failed: ${detailed}`, cause: error }),
  })
}

// ---------------------------------------------------------------------------
// Protocol: DeepSeek web stream frames -> LLMEvent
// ---------------------------------------------------------------------------

const WireEvent = Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
])
type WireEvent = Schema.Schema.Type<typeof WireEvent>

const RequestBody = Schema.Struct({
  provider: Schema.Literal("deepseek-account"),
  modelID: Schema.String,
})
type RequestBody = Schema.Schema.Type<typeof RequestBody>

const TEXT_ID = "deepseek-text-0"
const REASONING_ID = "deepseek-reasoning-0"

interface StreamState {
  started: boolean
  done: boolean
  content: string
  visibleText: string
  thinking: string
  emittedThinking: number
  reasoningStarted: boolean
  reasoningClosed: boolean
  textStarted: boolean
  textClosed: boolean
  scanFrom: number
  toolMode: "none" | "tool_call" | "dsml"
  toolCalls: number
  toolNames: Map<string, { readonly name: string; readonly namespace?: string }>
  hintFinishReason?: string | null
}

function initialState(request: LLMRequest): StreamState {
  const toolNames = new Map<string, { readonly name: string; readonly namespace?: string }>()
  for (const tool of collectTools(request)) {
    toolNames.set(tool.definition.name, { name: tool.name, ...(tool.namespace ? { namespace: tool.namespace } : {}) })
  }
  return {
    started: false,
    done: false,
    content: "",
    visibleText: "",
    thinking: "",
    emittedThinking: 0,
    reasoningStarted: false,
    reasoningClosed: false,
    textStarted: false,
    textClosed: false,
    scanFrom: 0,
    toolMode: "none",
    toolCalls: 0,
    toolNames,
  }
}

function ensureStarted(state: StreamState, out: LLMEvent[]) {
  if (state.started) return
  state.started = true
  out.push(LLMEvent.stepStart({ index: 0 }))
}

function emitVisible(state: StreamState, out: LLMEvent[], chunk: string) {
  if (!chunk) return
  if (!state.textStarted) {
    state.textStarted = true
    out.push(LLMEvent.textStart({ id: TEXT_ID }))
  }
  state.visibleText += chunk
  out.push(LLMEvent.textDelta({ id: TEXT_ID, text: chunk }))
}

function emitReasoning(state: StreamState, out: LLMEvent[], fullThinking: string) {
  if (!fullThinking || fullThinking.length <= state.emittedThinking) return
  if (!state.reasoningStarted) {
    state.reasoningStarted = true
    out.push(LLMEvent.reasoningStart({ id: REASONING_ID }))
  }
  const delta = fullThinking.slice(state.emittedThinking)
  state.emittedThinking = fullThinking.length
  state.thinking = fullThinking
  out.push(LLMEvent.reasoningDelta({ id: REASONING_ID, text: delta }))
}

function emitToolCall(state: StreamState, out: LLMEvent[], call: ToolCall) {
  const mapped = state.toolNames.get(call.name)
  const name = mapped?.name ?? call.name
  const namespace = mapped?.namespace
  const id = `call_${++state.toolCalls}`
  const args = call.arguments && typeof call.arguments === "object" ? call.arguments : {}
  const text = safeJson(args)
  out.push(LLMEvent.toolInputStart({ id, name, ...(namespace ? { namespace } : {}) }))
  out.push(LLMEvent.toolInputDelta({ id, name, ...(namespace ? { namespace } : {}), text, input: args }))
  out.push(LLMEvent.toolInputEnd({ id, name, ...(namespace ? { namespace } : {}) }))
  out.push(LLMEvent.toolCall({ id, name, ...(namespace ? { namespace } : {}), input: args }))
}

/**
 * Streams visible text outside tool-call blocks (`<tool_call>` JSON blocks and
 * DeepSeek's native DSML blocks) and emits each tool call the moment its closing
 * marker arrives. Unclosed or fenced blocks are recovered when the final result
 * arrives.
 */
function advanceContent(state: StreamState, out: LLMEvent[], fullContent: string) {
  let guard = 0
  while (guard++ < 10_000) {
    if (state.toolMode === "none") {
      const next = findToolSyntaxOpen(fullContent, state.scanFrom)
      if (!next) {
        const held = partialToolSyntaxLength(fullContent)
        let safeEnd = Math.max(state.scanFrom, fullContent.length - held)
        if (safeEnd > state.scanFrom) {
          emitVisible(state, out, fullContent.slice(state.scanFrom, safeEnd))
          state.scanFrom = safeEnd
        }
        break
      }
      if (next.index > state.scanFrom) {
        emitVisible(state, out, fullContent.slice(state.scanFrom, next.index))
        state.scanFrom = next.index
      }
      state.toolMode = next.kind
      continue
    }
    if (state.toolMode === "tool_call") {
      const close = fullContent.toLowerCase().indexOf(TOOL_CALL_CLOSE, state.scanFrom)
      if (close === -1) break
      const end = close + TOOL_CALL_CLOSE.length
      const block = fullContent.slice(state.scanFrom, end)
      for (const call of parseToolCalls(block).calls) emitToolCall(state, out, call)
      state.scanFrom = end
      state.toolMode = "none"
      continue
    }
    const close = findDsmlCallsClose(fullContent, state.scanFrom)
    if (!close) break
    const block = fullContent.slice(state.scanFrom, close.end)
    for (const call of parseToolCalls(block).calls) emitToolCall(state, out, call)
    state.scanFrom = close.end
    state.toolMode = "none"
  }
}

function finishReasonFor(state: StreamState, done: WireEvent): LLMEvent extends never ? never : {
  normalized: "stop" | "length" | "tool-calls" | "content-filter" | "error"
  raw?: string
} {
  const raw =
    (typeof done.finishReason === "string" && done.finishReason) ||
    state.hintFinishReason ||
    (typeof done.status === "string" ? done.status : undefined)
  if (state.toolCalls > 0) return raw ? { normalized: "tool-calls", raw } : { normalized: "tool-calls" }
  const lowered = (raw ?? "").toLowerCase()
  if (lowered.includes("length") || lowered.includes("max_tokens")) return { normalized: "length", ...(raw ? { raw } : {}) }
  if (lowered.includes("content_filter") || lowered.includes("content-filter") || lowered.includes("sensitive")) {
    return { normalized: "content-filter", ...(raw ? { raw } : {}) }
  }
  if (lowered.includes("error")) return { normalized: "error", ...(raw ? { raw } : {}) }
  if (typeof done.status === "string" && (done.status === "INCOMPLETE" || done.status === "WIP")) {
    return { normalized: "length", ...(raw ? { raw } : {}) }
  }
  return raw ? { normalized: "stop", raw } : { normalized: "stop" }
}

function usageFor(done: WireEvent) {
  const total = typeof done.tokenUsage === "number" && Number.isFinite(done.tokenUsage) && done.tokenUsage > 0 ? done.tokenUsage : undefined
  if (total === undefined) return undefined
  return { inputTokens: total, totalTokens: total }
}

function finalize(state: StreamState, done: WireEvent, out: LLMEvent[]) {
  const doneText = typeof done.text === "string" && done.text.length >= state.content.length ? done.text : state.content
  const doneThinking = typeof done.thinking === "string" ? done.thinking : state.thinking

  if (doneText !== state.content) {
    state.content = doneText
    advanceContent(state, out, doneText)
  }
  if (state.toolMode === "none" && state.scanFrom < doneText.length) {
    emitVisible(state, out, doneText.slice(state.scanFrom))
    state.scanFrom = doneText.length
  }
  emitReasoning(state, out, doneThinking)

  const parsed = parseToolCalls(doneText)
  if (parsed.calls.length > state.toolCalls) {
    for (const call of parsed.calls.slice(state.toolCalls)) emitToolCall(state, out, call)
  }

  if (state.textStarted && !state.textClosed) {
    state.textClosed = true
    out.push(LLMEvent.textEnd({ id: TEXT_ID, text: state.visibleText }))
  }
  if (state.reasoningStarted && !state.reasoningClosed) {
    state.reasoningClosed = true
    out.push(LLMEvent.reasoningEnd({ id: REASONING_ID, text: state.thinking }))
  }

  const reason = finishReasonFor(state, done)
  const usage = usageFor(done)
  out.push(LLMEvent.stepFinish({ index: 0, reason, ...(usage ? { usage } : {}) }))
  out.push(LLMEvent.finish({ reason, ...(usage ? { usage } : {}) }))
  state.done = true
}

const protocol = Protocol.make({
  id: "deepseek-account-web" as never,
  body: {
    schema: RequestBody,
    from: (request) => Effect.succeed({ provider: "deepseek-account" as const, modelID: request.model.id }),
  },
  stream: {
    event: WireEvent,
    initial: (request) => initialState(request),
    step: (state, event) =>
      Effect.sync(() => {
        if (state.done) return [state, [] as LLMEvent[]] as const
        const out: LLMEvent[] = []
        const type = String(event.type)
        if (type === "delta" || type === "done" || type === "hint" || type === "error") ensureStarted(state, out)
        if (type === "delta") {
          const thinking = typeof event.thinking === "string" ? event.thinking : state.thinking
          emitReasoning(state, out, thinking)
          if (typeof event.content === "string" && event.content.length >= state.content.length) {
            state.content = event.content
            advanceContent(state, out, event.content)
          } else if (typeof event.content === "string" && event.content.length > 0) {
            state.content = event.content
            advanceContent(state, out, event.content)
          }
          return [state, out] as const
        }
        if (type === "hint") {
          if (typeof event.finishReason === "string") state.hintFinishReason = event.finishReason
          return [state, out] as const
        }
        if (type === "error") {
          state.done = true
          out.push(
            LLMEvent.providerError({
              message: typeof event.message === "string" ? event.message : "DeepSeek stream failed",
            }),
          )
          return [state, out] as const
        }
        if (type === "done") finalize(state, event, out)
        return [state, out] as const
      }),
  },
})

// ---------------------------------------------------------------------------
// Media uploads
// ---------------------------------------------------------------------------

interface UploadCandidate {
  readonly data: Buffer
  readonly fileName: string
  readonly contentType: string
}

async function toUploadCandidate(
  media: import("../media.js").Media.Asset,
  filename: string | undefined,
  index: number,
  signal: AbortSignal,
): Promise<{ upload?: UploadCandidate; existingId?: string; error?: string }> {
  const fileName = filename || `attachment-${index + 1}`
  const source = media.source
  if (source.type === "base64") {
    return { upload: { data: Buffer.from(source.data, "base64"), fileName, contentType: media.mediaType || source.mediaType } }
  }
  if (source.type === "bytes") {
    return { upload: { data: Buffer.from(source.data), fileName, contentType: media.mediaType || source.mediaType } }
  }
  if (source.type === "ref") {
    if (source.provider === "deepseek-account") return { existingId: source.id }
    return { error: `Cannot attach file "${fileName}": provider references from ${source.provider} are not supported by DeepSeek Account.` }
  }
  try {
    const response = await fetch(source.url, { signal })
    if (!response.ok) return { error: `Could not download "${fileName}" for upload (HTTP ${response.status}).` }
    const buffer = Buffer.from(await response.arrayBuffer())
    return {
      upload: {
        data: buffer,
        fileName,
        contentType: media.mediaType || source.mediaType || response.headers.get("content-type") || "application/octet-stream",
      },
    }
  } catch (error) {
    return { error: `Could not download "${fileName}" for upload: ${error instanceof Error ? error.message : String(error)}` }
  }
}

async function uploadMedia(
  client: DeepSeekClient,
  mediaParts: ReadonlyArray<{ media: import("../media.js").Media.Asset; filename?: string }>,
  options: { modelType: string; thinking: boolean },
  signal: AbortSignal,
): Promise<string[]> {
  const ids: string[] = []
  const names: string[] = []
  const uploads: UploadCandidate[] = []
  for (let index = 0; index < mediaParts.length; index++) {
    const part = mediaParts[index]!
    const candidate = await toUploadCandidate(part.media, part.filename, index, signal)
    if (candidate.error) throw new InvalidRequestError({ message: candidate.error })
    if (candidate.existingId) {
      ids.push(candidate.existingId)
      names.push(part.filename ?? candidate.existingId)
    }
    if (candidate.upload) {
      uploads.push(candidate.upload)
      names.push(candidate.upload.fileName)
    }
  }
  if (uploads.length === 0) return ids
  const uploaded = await client.uploadFiles(
    uploads.map((upload) => ({ data: upload.data, fileName: upload.fileName, contentType: upload.contentType })),
    { modelType: options.modelType, thinking: options.thinking, signal },
  )
  const finished = await client.waitForFiles(
    uploaded.map((file) => file.id),
    { signal },
  )
  for (const file of finished) {
    if (file.status !== "SUCCESS" || file.auditResult === "reject") {
      throw new InvalidRequestError({
        message: `DeepSeek could not process the attached file "${file.fileName || file.id}" (status ${file.status}${file.auditResult ? `, audit ${file.auditResult}` : ""}). Please try another file.`,
      })
    }
    ids.push(file.id)
  }
  void names
  return ids
}

// ---------------------------------------------------------------------------
// Transport: one DeepSeek web call per LLMRequest
// ---------------------------------------------------------------------------

interface PreparedRequest {
  readonly config: AccountConfig
  readonly modelID: string
}

type Emitter = {
  emit(frame: WireEvent): void
  fail(error: AIError): void
  end(): void
}

function buildClient(config: AccountConfig): DeepSeekClient {
  const token = normalizeToken(config.token)
  if (!token) throw new DeepSeekAuthMissingError()
  return new DeepSeekClient({
    token,
    baseUrl: config.baseURL,
    deviceId: config.deviceId,
    did: config.did,
    shumeiDeviceId: config.shumeiDeviceId ?? null,
    settingsJwt: config.settingsJwt,
    cookies: config.cookies,
    locale: config.locale,
    clientVersion: config.clientVersion,
    timezoneOffsetSeconds: config.timezoneOffsetSeconds,
    userAgent: config.userAgent,
  })
}

function completionOptions(config: AccountConfig): Pick<ChatCompletionOptions, "thinking" | "search" | "modelType"> {
  return {
    thinking: config.thinking ?? false,
    search: config.search ?? true,
    modelType: config.modelType ?? "default",
  }
}

/**
 * DeepSeek's web backend aborts thinking-mode generations with a
 * `generation_err` hint when the model starts emitting custom DSML tool calls.
 * The fast mode streams the same calls as plain text, so retry the same
 * assistant message with thinking disabled.
 */
function generationErrorResponseId(error: unknown): number | null {
  if (!(error instanceof DeepSeekApiError)) return null
  const details = error.details as
    | { hint?: { finishReason?: string | null; finish_reason?: string | null }; result?: CompletionResult }
    | undefined
  const hint = details?.hint
  const finishReason = hint?.finishReason ?? hint?.finish_reason
  if (finishReason !== "generation_err") return null
  const result = (error as { result?: CompletionResult }).result ?? details?.result
  const id = result?.responseMessageId ?? result?.messageId
  return typeof id === "number" ? id : null
}

/** True for DeepSeek's ambiguous "Server is temporarily unavailable." hint, which can also signal a mute. */
function isUnavailableHintError(error: unknown): boolean {
  if (!(error instanceof DeepSeekApiError)) return false
  const hint = (
    error.details as
      | { hint?: { content?: unknown; finishReason?: unknown; finish_reason?: unknown } }
      | undefined
  )?.hint
  const content = typeof hint?.content === "string" && hint.content ? hint.content : error.message
  const finishReason = hint?.finishReason ?? hint?.finish_reason
  return finishReason === "generation_err" || /server is temporarily unavailable/i.test(content)
}

// ---------------------------------------------------------------------------
// Device checks / token rotation / mute probing
// ---------------------------------------------------------------------------

const STATUS_PROBE_INTERVAL_MS = 60_000
const THROTTLE_LIMIT = 256
const lastStatusProbeAt = new Map<string, number>()

function throttleKey(token: string, deviceId?: string): string {
  return hashText(`${deviceId ?? ""}\u0000${token}`)
}

function throttleAllows(map: Map<string, number>, key: string, intervalMs: number, now = Date.now()): boolean {
  const last = map.get(key)
  if (last !== undefined && now - last < intervalMs) return false
  if (map.size >= THROTTLE_LIMIT) {
    for (const [entryKey, at] of map) {
      if (now - at >= intervalMs) map.delete(entryKey)
    }
    if (map.size >= THROTTLE_LIMIT) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
  }
  map.set(key, now)
  return true
}

/**
 * Call `check_device` so DeepSeek hands over a rotated web token when the
 * server invalidated the previous one. Like the web client, the proactive
 * report runs once per token per process (browser login records its own
 * report), while `force` retries once after a 40003 auth failure.
 */
async function refreshSessionToken(
  client: DeepSeekClient,
  signal: AbortSignal,
  options: { force?: boolean; phase?: "proactive" | "forced"; sessionID?: string } = {},
): Promise<{ rotated: boolean; skipped: boolean }> {
  const phase = options.phase ?? (options.force ? "forced" : "proactive")
  const baseFields = {
    sessionID: options.sessionID,
    phase,
    token: tokenFingerprint(client.token),
    deviceIdPresent: Boolean(client.deviceId),
  }
  if (!options.force && isDeviceReported(client.token, client.deviceId)) {
    diag("info", "device check skipped", { ...baseFields, reason: "already-reported" }, options.sessionID)
    return { rotated: false, skipped: true }
  }
  diag("info", "device check start", baseFields, options.sessionID)
  markDeviceReported(client.token, client.deviceId)
  const startedAt = Date.now()
  try {
    const result = await client.checkDevice({ signal })
    if (result.rotated) {
      markDeviceReported(result.token, client.deviceId)
    }
    diag(
      result.rotated ? "warn" : "info",
      "device check completed",
      {
        ...baseFields,
        rotated: result.rotated,
        tokenAfter: tokenFingerprint(result.token),
        rotatePresent: result.rotatePresent,
        status: result.status,
        code: result.code,
        bizCode: result.bizCode,
        traceId: result.traceId,
        durationMs: Date.now() - startedAt,
      },
      options.sessionID,
    )
    return { rotated: result.rotated, skipped: false }
  } catch (error) {
    diag(
      "warn",
      "device check failed",
      { ...baseFields, durationMs: Date.now() - startedAt, ...errorDiagnosticFields(error) },
      options.sessionID,
    )
    throw error
  }
}

/**
 * `generation_err` hint "Server is temporarily unavailable." is also what
 * DeepSeek returns for muted accounts. Ask `chat/status` once (throttled) to
 * tell a real transient failure from a mute; only trust an active mute.
 */
async function probeMuteStatus(client: DeepSeekClient, signal: AbortSignal): Promise<DeepSeekMutedError | null> {
  const key = throttleKey(client.token, client.deviceId)
  if (!throttleAllows(lastStatusProbeAt, key, STATUS_PROBE_INTERVAL_MS)) return null
  let status: unknown
  try {
    status = await client.getStatus(signal)
  } catch (error) {
    if (isMutedError(error)) return error
    return null
  }
  const parsed = parseMuteState(status)
  if (!parsed || !isMuteStateActive(parsed)) return null
  return new DeepSeekMutedError(
    parsed.message
      ? `DeepSeek temporarily muted this account. ${parsed.message}`
      : "DeepSeek temporarily muted this account.",
    {
      code: 50006,
      restriction: "muted",
      muteUntil: parsed.muteUntil,
      muteMessage: parsed.message ?? null,
      details: status,
    },
  )
}

async function completeWithToolFallback(input: {
  readonly client: DeepSeekClient
  readonly sessionID: string
  readonly remoteSessionId: string
  readonly prompt: string
  readonly options: Pick<ChatCompletionOptions, "thinking" | "search" | "modelType">
  readonly parentMessageId: number | null | undefined
  readonly refFileIds?: string[]
  readonly hasTools: boolean
  readonly signal: AbortSignal
  readonly onEvent: (event: DeepSeekStreamEvent) => void
  readonly onRetry?: () => void
  readonly onAuthRetry?: () => Promise<boolean>
}): Promise<CompletionResult> {
  const baseFields = {
    sessionID: input.sessionID,
    remoteSessionId: input.remoteSessionId,
    thinking: Boolean(input.options.thinking),
    search: Boolean(input.options.search),
    tools: input.hasTools,
    token: tokenFingerprint(input.client.token),
  }
  const startedAt = Date.now()
  diag("info", "completion start", baseFields, input.sessionID)
  let result: CompletionResult
  try {
    result = await input.client.chatCompletion(input.remoteSessionId, input.prompt, {
      ...input.options,
      parentMessageId: input.parentMessageId,
      refFileIds: input.refFileIds,
      signal: input.signal,
      onEvent: input.onEvent,
    })
  } catch (error) {
    diag(
      "warn",
      "completion failed",
      { ...baseFields, durationMs: Date.now() - startedAt, ...errorDiagnosticFields(error) },
      input.sessionID,
    )
    const fallbackId = input.options.thinking && input.hasTools ? generationErrorResponseId(error) : null
    if (fallbackId === null) throw error
    // Record the hint that triggered the fallback before regenerate can fail or mask it.
    const primary = errorDiagnosticFields(error)
    diag(
      "info",
      "tool fallback start",
      {
        ...baseFields,
        childMessageId: fallbackId,
        thinking: false,
        primaryHintFinishReason: primary.hintFinishReason,
        primaryHintContent: primary.hintContent,
        primaryMessage: primary.message,
      },
      input.sessionID,
    )
    input.onRetry?.()
    for (let attempt = 1; attempt <= 2; attempt++) {
      let retryFrames = 0
      const onRegenerateEvent = (event: DeepSeekStreamEvent) => {
        retryFrames += 1
        input.onEvent(event)
      }
      const retryStartedAt = Date.now()
      try {
        const regenerated = await input.client.regenerate(input.remoteSessionId, fallbackId, {
          thinking: false,
          search: input.options.search,
          modelType: input.options.modelType,
          signal: input.signal,
          onEvent: onRegenerateEvent,
        })
        diag(
          "info",
          "tool fallback completed",
          {
            ...baseFields,
            childMessageId: fallbackId,
            attempt,
            durationMs: Date.now() - retryStartedAt,
            messageId: regenerated.messageId ?? regenerated.responseMessageId ?? undefined,
            status: regenerated.status,
            textLength: regenerated.text?.length ?? 0,
            thinkingLength: regenerated.thinking?.length ?? 0,
          },
          input.sessionID,
        )
        return regenerated
      } catch (regenerateError) {
        diag(
          "warn",
          "tool fallback failed",
          {
            ...baseFields,
            childMessageId: fallbackId,
            attempt,
            retryFrames,
            durationMs: Date.now() - retryStartedAt,
            ...errorDiagnosticFields(regenerateError),
          },
          input.sessionID,
        )
        // DeepSeek may have rotated the session token server-side while the primary call was
        // streaming. If regenerate is rejected with 40003 before streaming anything, ask
        // check_device once for a replacement token and retry only the regenerate call.
        if (attempt === 1 && retryFrames === 0 && isAuthError(regenerateError) && input.onAuthRetry) {
          let rotated = false
          try {
            rotated = await input.onAuthRetry()
          } catch (checkError) {
            if (isAbortError(checkError)) throw checkError
            if (isAuthError(checkError) || isMutedError(checkError)) throw checkError
            rotated = false
          }
          if (rotated) {
            diag(
              "info",
              "tool fallback retry",
              { ...baseFields, childMessageId: fallbackId, token: tokenFingerprint(input.client.token) },
              input.sessionID,
            )
            continue
          }
        }
        throw regenerateError
      }
    }
    throw new DeepSeekApiError("DeepSeek tool fallback did not complete")
  }
  diag(
    "info",
    "completion completed",
    {
      ...baseFields,
      durationMs: Date.now() - startedAt,
      messageId: result.messageId ?? result.responseMessageId ?? undefined,
      status: result.status,
      textLength: result.text?.length ?? 0,
      thinkingLength: result.thinking?.length ?? 0,
    },
    input.sessionID,
  )
  return result
}

async function runEphemeral(input: {
  readonly client: DeepSeekClient
  readonly config: AccountConfig
  readonly request: LLMRequest
  readonly sessionID: string
  readonly signal: AbortSignal
  readonly emitter: Emitter
  readonly system: string
  readonly promptTools: ToolDefinition[]
}) {
  const { client, config, request, sessionID, signal, emitter, system, promptTools } = input
  const transcript = renderTranscript(request.messages)
  const options = completionOptions(config)
  const created = await client.createSession(signal)
  const remoteID = created.id
  try {
    const userText = transcript.text.trim() || "Please continue."
    const prompt = buildBootstrapPrompt({ system, tools: promptTools, userText })
    let hintFinishReason: string | null = null
    const onEvent = (event: DeepSeekStreamEvent) => {
      if (event.type === "delta") {
        emitter.emit({ type: "delta", content: event.content, thinking: event.thinking })
      } else if (event.type === "hint") {
        if (event.data?.finishReason) hintFinishReason = event.data.finishReason
        emitter.emit({ type: "hint", finishReason: event.data?.finishReason ?? null })
      } else if (event.type === "title" && event.title) {
        emit({ type: "title", sessionID, title: event.title })
      }
    }
    const result = await completeWithToolFallback({
      client,
      sessionID,
      remoteSessionId: remoteID,
      prompt,
      options,
      parentMessageId: null,
      hasTools: promptTools.length > 0,
      signal,
      onEvent,
      onRetry: () => {
        hintFinishReason = null
        emitter.emit({ type: "hint", finishReason: "" })
      },
      onAuthRetry: async () =>
        (await refreshSessionToken(client, signal, { force: true, phase: "forced", sessionID })).rotated,
    })
    emitter.emit({
      type: "done",
      text: result.text,
      thinking: result.thinking,
      status: result.status,
      messageId: result.messageId,
      title: result.title ?? undefined,
      tokenUsage: result.tokenUsage ?? undefined,
      finishReason: hintFinishReason ?? undefined,
    })
    emitter.end()
  } finally {
    // Ephemeral helper chats (compaction, generate, side questions) never linger remotely.
    void client.deleteSession(remoteID).catch(() => undefined)
  }
}

async function runPrimary(input: {
  readonly client: DeepSeekClient
  readonly config: AccountConfig
  readonly request: LLMRequest
  readonly sessionID: string
  readonly signal: AbortSignal
  readonly emitter: Emitter
  readonly system: string
  readonly tools: ToolDefinition[]
}) {
  const { client, config, request, sessionID, signal, emitter, system, tools } = input
  const modelID = request.model.id
  const signature = instructionsSignature(system, tools)
  const previous = getDeepSeekAccountMapping(sessionID)
  const state: DeepSeekAccountMapping = { ...(previous ?? {}), modelID }
  const options = completionOptions(config)
  const messages = request.messages

  // 1. Detect a new DeepSeek-aware compaction checkpoint: rotate to a fresh remote chat.
  const compactionIndex = lastCompactionIndex(messages)
  const compactionKey = compactionIndex >= 0 ? hashText(messageText(messages[compactionIndex]!)) : undefined
  const rotated = compactionIndex >= 0 && compactionKey !== undefined && compactionKey !== state.lastCompactionKey

  let oldRemoteID: string | undefined
  let effective: {
    remoteSessionId?: string
    parentMessageId?: number | null
    initialized: boolean
    signature?: string
    sentUpTo: number
    tokensSinceRefresh: number
    lastCompactionKey?: string
  } = {
    remoteSessionId: state.remoteSessionId,
    parentMessageId: state.parentMessageId,
    initialized: Boolean(state.initialized && state.remoteSessionId),
    signature: state.signature,
    sentUpTo: typeof state.sentUpTo === "number" ? state.sentUpTo : 0,
    tokensSinceRefresh: typeof state.tokensSinceRefresh === "number" ? state.tokensSinceRefresh : 0,
    lastCompactionKey: state.lastCompactionKey,
  }

  let uploadedIds: string[] = []
  let userText = ""

  if (rotated) {
    oldRemoteID = state.remoteSessionId
    effective.remoteSessionId = undefined
    effective.parentMessageId = null
    effective.initialized = false
    effective.sentUpTo = 0
    effective.tokensSinceRefresh = 0
    effective.lastCompactionKey = compactionKey
    const transcript = renderTranscript(messages, compactionIndex)
    userText = transcript.text.trim() || "Please continue from the summary above."
    if (transcript.media.length > 0) {
      uploadedIds = await uploadMedia(client, transcript.media, { modelType: options.modelType ?? "default", thinking: Boolean(options.thinking) }, signal)
    }
  } else {
    if (!effective.initialized) {
      // A brand-new remote chat always starts with a bootstrap message that rebuilds context from the app history.
      effective.sentUpTo = 0
      effective.parentMessageId = null
      effective.signature = undefined
      effective.tokensSinceRefresh = 0
    }
    if (effective.sentUpTo > messages.length) effective.sentUpTo = 0
    const start = effective.sentUpTo
    const userTexts: string[] = []
    const toolResults: ToolResult[] = []
    const media: Array<{ media: import("../media.js").Media.Asset; filename?: string }> = []
    for (const message of messages.slice(start)) {
      if (message.role === "assistant" || message.role === "system") continue
      if (message.role === "user") {
        for (const part of message.content) {
          if (part.type === "text") {
            if (part.text.trim()) userTexts.push(part.text)
          } else if (part.type === "media") {
            media.push({ media: part.media, filename: part.filename })
          } else if (part.type === "compaction" && typeof part.text === "string") {
            userTexts.push(part.text)
          }
        }
        continue
      }
      if (message.role === "tool") {
        for (const part of message.content) {
          if (part.type === "tool-result") toolResults.push(toolResultFromPart(part))
        }
      }
    }
    if (media.length > 0) {
      uploadedIds = await uploadMedia(client, media, { modelType: options.modelType ?? "default", thinking: Boolean(options.thinking) }, signal)
    }
    const sections: string[] = []
    if (userTexts.length > 0) sections.push(userTexts.join("\n\n"))
    if (toolResults.length > 0) sections.push(formatToolResults(toolResults))
    userText = sections.join("\n\n").trim()
    if (!userText) {
      // No new user/tool content was found (e.g. the previous attempt failed after the user message).
      const fallback = [...messages].reverse().find((message) => message.role === "user" || message.role === "tool")
      if (fallback) {
        const rendered = renderTranscript([fallback])
        userText = rendered.text.replace(/^(?:User|Tool):\n/, "").trim()
        if (fallback.role === "user" && rendered.media.length > 0 && uploadedIds.length === 0) {
          uploadedIds = await uploadMedia(client, rendered.media, { modelType: options.modelType ?? "default", thinking: Boolean(options.thinking) }, signal)
        }
      }
    }
    if (!userText) userText = "Continue."
  }

  // Guarantee a remote session exists before sending.
  if (!effective.remoteSessionId) {
    const created = await client.createSession(signal)
    effective.remoteSessionId = created.id
    effective.initialized = false
    effective.parentMessageId = null
    effective.sentUpTo = 0
    effective.signature = undefined
    effective.tokensSinceRefresh = 0
    // Persist the session mapping immediately so remote delete sync can clean it up even if this send fails.
    commitMapping(sessionID, {
      ...state,
      remoteSessionId: effective.remoteSessionId,
      parentMessageId: null,
      initialized: false,
      sentUpTo: 0,
      signature: undefined,
      tokensSinceRefresh: 0,
      lastCompactionKey: effective.lastCompactionKey,
      modelID,
    })
  }

  const remoteSessionId = effective.remoteSessionId!
  let prompt: string
  let nextSignature = effective.signature
  let nextTokens = effective.tokensSinceRefresh

  if (!effective.initialized) {
    prompt = buildBootstrapPrompt({ system, tools, userText })
    nextSignature = signature
    nextTokens = 0
  } else {
    const changed = signature !== effective.signature
    const refreshDue = effective.tokensSinceRefresh + approxTokens(userText) >= INSTRUCTIONS_REFRESH_TOKENS
    if (changed || refreshDue) {
      const update = buildSystemUpdate(system, tools)
      prompt = update ? prependSystemUpdate(update, userText) : userText
      nextSignature = signature
      nextTokens = 0
    } else {
      prompt = userText
    }
  }

  let hintFinishReason: string | null = null
  let latestTitle: string | null | undefined
  const onEvent = (event: DeepSeekStreamEvent) => {
    switch (event.type) {
      case "delta":
        emitter.emit({ type: "delta", content: event.content, thinking: event.thinking })
        break
      case "hint":
        if (event.data?.finishReason) hintFinishReason = event.data.finishReason
        emitter.emit({ type: "hint", finishReason: event.data?.finishReason ?? null })
        break
      case "title":
        if (event.title) {
          latestTitle = event.title
          emit({ type: "title", sessionID, title: event.title })
        }
        break
      case "session_updated":
        break
      default:
        break
    }
  }

  const parentMessageId =
    typeof effective.parentMessageId === "number"
      ? effective.parentMessageId
      : effective.initialized
        ? undefined
        : null

  try {
    const result = await completeWithToolFallback({
      client,
      sessionID,
      remoteSessionId,
      prompt,
      options,
      parentMessageId,
      refFileIds: uploadedIds.length > 0 ? uploadedIds : undefined,
      hasTools: tools.length > 0,
      signal,
      onEvent,
      onRetry: () => {
        hintFinishReason = null
        emitter.emit({ type: "hint", finishReason: "" })
      },
      onAuthRetry: async () =>
        (await refreshSessionToken(client, signal, { force: true, phase: "forced", sessionID })).rotated,
    })
    const messageId =
      typeof result.messageId === "number"
        ? result.messageId
        : typeof result.responseMessageId === "number"
          ? result.responseMessageId
          : (effective.parentMessageId ?? null)

    const mapping: DeepSeekAccountMapping = {
      ...state,
      remoteSessionId,
      parentMessageId: messageId,
      signature: nextSignature,
      initialized: true,
      sentUpTo: messages.length,
      tokensSinceRefresh:
        (effective.initialized ? nextTokens : 0) + approxTokens(prompt) + approxTokens(result.text ?? ""),
      lastCompactionKey: rotated ? compactionKey : state.lastCompactionKey,
      title: result.title ?? latestTitle ?? state.title ?? null,
      modelID,
      updatedAt: Date.now(),
    }
    commitMapping(sessionID, mapping)
    if (result.title ?? latestTitle) {
      emit({ type: "title", sessionID, title: String(result.title ?? latestTitle) })
    }

    emitter.emit({
      type: "done",
      text: result.text,
      thinking: result.thinking,
      status: result.status,
      messageId,
      title: result.title ?? latestTitle ?? undefined,
      tokenUsage: result.tokenUsage ?? undefined,
      finishReason: hintFinishReason ?? undefined,
    })
    emitter.end()

    // The old remote chat is no longer referenced by this app conversation.
    if (rotated && oldRemoteID && oldRemoteID !== remoteSessionId) {
      void client.deleteSession(oldRemoteID).catch(() => undefined)
    }
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      emitter.end()
      return
    }
    throw error
  }
}

async function runDeepSeek(
  prepared: PreparedRequest,
  request: LLMRequest,
  signal: AbortSignal,
  emitter: Emitter,
): Promise<void> {
  const sessionID = sessionIdOf(request)
  const config = prepared.config
  let failed: AIError | undefined

  // DeepSeek titles a new remote chat itself and streams the title inside the primary
  // completion. Core's separate title request would create another remote chat, completion and
  // delete on the account, which the real web client never does, so answer it with no title and
  // let the native title event rename the conversation.
  if (requestKind(request) === "title") {
    emitter.emit({ type: "done", text: "", thinking: "", status: "FINISHED" })
    emitter.end()
    return
  }

  // A persisted temporary mute fails fast without touching DeepSeek again;
  // retrying or signing in while muted only adds more risk-control pressure.
  if (typeof config.muteUntil === "number" && config.muteUntil > Date.now()) {
    const error = new DeepSeekMutedError("DeepSeek temporarily muted this account.", {
      code: 50006,
      restriction: "muted",
      muteUntil: config.muteUntil,
    })
    const mapped = mapDeepSeekError(error)
    emit({ type: "muted", sessionID, message: mapped.reason.message, muteUntil: config.muteUntil })
    emitter.fail(mapped)
    return
  }
  if (typeof config.muteUntil === "number") {
    // The stored restriction window has elapsed; clear it so the live account state applies again.
    emit({ type: "session-update", sessionID, muteUntil: null })
  }

  let frames = 0
  const tracked: Emitter = {
    emit: (frame) => {
      frames += 1
      emitter.emit(frame)
    },
    fail: (error) => emitter.fail(error),
    end: () => emitter.end(),
  }

  try {
    const client = buildClient(config)
    client.onSessionUpdate = (patch) => {
      const update: { type: "session-update"; sessionID: string; settingsJwt?: string; token?: string } = {
        type: "session-update",
        sessionID,
      }
      if (patch.settingsJwt) update.settingsJwt = patch.settingsJwt
      if (patch.token) update.token = patch.token
      if (update.settingsJwt || update.token) emit(update)
    }

    // Keep the device identity fresh with DeepSeek so it can hand over rotated tokens.
    // Only a stored, stable device id is worth reporting; a generated fallback id would look like a new device.
    if (config.deviceId) {
      try {
        await refreshSessionToken(client, signal, { sessionID, phase: "proactive" })
      } catch (error) {
        if (isAbortError(error) || isAuthError(error) || isMutedError(error)) throw error
        // Transient check_device failure (network, 5xx): keep going, the actual request reports real errors.
      }
    }

    const baseSystem = request.system
      .map((part) => part.text)
      .filter((text) => text.trim().length > 0)
      .join("\n\n")
    // After a compaction checkpoint the baseline already includes earlier deltas, so only fold updates after it.
    const systemStart = lastCompactionIndex(request.messages)
    const system = effectiveSystemInstructions(baseSystem, request.messages, systemStart >= 0 ? systemStart : 0)
    const promptTools = collectTools(request)
    const tools = promptTools.map((tool) => tool.definition)
    const kind = requestKind(request)

    const runAttempt = async () => {
      if (kind !== "primary") {
        await runEphemeral({ client, config, request, sessionID, signal, emitter: tracked, system, promptTools: tools })
        return
      }
      await runPrimary({ client, config, request, sessionID, signal, emitter: tracked, system, tools })
    }

    try {
      await runAttempt()
      return
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        emitter.end()
        return
      }
      // DeepSeek rotates the web token server-side and only returns the replacement
      // through check_device. On a signed-out error before anything was streamed,
      // ask for the rotated token once and retry the run with it.
      if (isAuthError(error) && frames === 0) {
        let rotated = false
        try {
          rotated = (await refreshSessionToken(client, signal, { force: true, phase: "forced", sessionID })).rotated
        } catch (checkError) {
          if (isAbortError(checkError)) {
            emitter.end()
            return
          }
          if (isAuthError(checkError) || isMutedError(checkError)) throw checkError
        }
        if (rotated) {
          await runAttempt()
          return
        }
      } else if (isAuthError(error) && frames > 0) {
        // The response stream already started, so the run cannot be replayed safely without
        // duplicating output; record why no automatic retry happened before asking to log in.
        diag(
          "warn",
          "auth failed after stream started",
          { sessionID, frames, token: tokenFingerprint(client.token), ...errorDiagnosticFields(error) },
          sessionID,
        )
      }
      if (isUnavailableHintError(error)) {
        const muted = await probeMuteStatus(client, signal)
        if (muted) throw muted
      }
      throw error
    }
  } catch (error) {
    if (signal.aborted || isAbortError(error)) {
      emitter.end()
      return
    }
    const mutedError = isMutedError(error) ? error : undefined
    failed = mapDeepSeekError(error)
    if (failed.reason.message.includes(MUTED_MARKER)) {
      if (mutedError && mutedError.restriction === "muted" && typeof mutedError.muteUntil === "number") {
        emit({ type: "session-update", sessionID, muteUntil: mutedError.muteUntil })
      }
      emit({
        type: "muted",
        sessionID,
        message: failed.reason.message,
        ...(mutedError && typeof mutedError.muteUntil === "number" ? { muteUntil: mutedError.muteUntil } : {}),
      })
    } else if (failed.reason.message.includes(CAPTCHA_REQUIRED_MARKER)) {
      emit({ type: "captcha", sessionID, message: failed.reason.message })
    } else if (failed.reason.message.includes(LOGIN_REQUIRED_MARKER)) {
      emit({ type: "login-required", sessionID, message: failed.reason.message })
    }
    emitter.fail(failed)
  }
}

function makeTransport(config: AccountConfig): Transport<RequestBody, PreparedRequest, WireEvent> {
  return {
    id: "deepseek-account-web",
    prepare: (input) => Effect.succeed({ config, modelID: input.body.modelID }),
    execute: (prepared, request) =>
      Effect.gen(function* () {
        const controller = new AbortController()
        return {
          frames: Stream.callback<WireEvent, AIError>((queue) =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
              const emitter: Emitter = {
                emit: (frame) => {
                  Queue.offerUnsafe(queue as Queue.Queue<WireEvent, AIError | Cause.Done>, frame)
                },
                fail: (error) => {
                  Queue.failCauseUnsafe(
                    queue as Queue.Queue<WireEvent, AIError | Cause.Done>,
                    Cause.fail(error),
                  )
                },
                end: () => {
                  Queue.endUnsafe(queue as Queue.Queue<WireEvent, AIError | Cause.Done>)
                },
              }
              yield* Effect.forkScoped(
                Effect.promise(() => runDeepSeek(prepared, request, controller.signal, emitter)),
              )
            }),
          ),
          raw: (frame) => frame,
        }
      }),
  }
}

// ---------------------------------------------------------------------------
// Route + provider package
// ---------------------------------------------------------------------------

function makeRoute(config: AccountConfig) {
  return Route.make({
    id: "deepseek-account",
    provider: id,
    protocol,
    endpoint: Endpoint.path("/", { baseURL: config.baseURL ?? DEFAULT_BASE_URL }),
    auth: Auth.none,
    transport: makeTransport(config),
    defaults: {
      ...(config.generation === undefined ? {} : { generation: config.generation }),
      ...(config.providerOptions === undefined ? {} : { providerOptions: config.providerOptions }),
      ...(config.headers === undefined ? {} : { headers: config.headers }),
      ...(config.body === undefined ? {} : { http: { body: config.body } }),
    },
  })
}

export const configure = (config: AccountConfig = {}) => {
  const route = makeRoute(config)
  return {
    id,
    route,
    model: (modelID: string) =>
      route.model({
        id: modelID,
        ...(config.http === undefined ? {} : { defaults: { http: HttpOptions.make(config.http) } }),
      }),
  }
}

export const model: ProviderPackage.Model<Settings> = (modelID, settings = {}) => {
  const {
    apiKey,
    token,
    baseURL,
    body,
    headers,
    generation,
    providerOptions,
    thinking,
    search,
    modelType,
    accessToken,
    ...native
  } = settings as Settings & { readonly accessToken?: string; readonly authToken?: string }
  const resolvedToken = normalizeToken(token ?? apiKey ?? accessToken)
  if (!resolvedToken) {
    throw new ProviderConfigurationError({
      provider: id,
      message:
        "DeepSeek Account is not signed in. Open Settings → Providers → DeepSeek Account and sign in with the login window, then try again.",
    })
  }
  const route = makeRoute({
    token: resolvedToken,
    baseURL: typeof baseURL === "string" ? baseURL : DEFAULT_BASE_URL,
    deviceId: typeof native.deviceId === "string" ? native.deviceId : undefined,
    did: typeof native.did === "string" ? native.did : undefined,
    shumeiDeviceId: typeof native.shumeiDeviceId === "string" ? native.shumeiDeviceId : null,
    settingsJwt: typeof native.settingsJwt === "string" ? native.settingsJwt : undefined,
    cookies: typeof native.cookies === "string" ? native.cookies : undefined,
    locale: typeof native.locale === "string" ? native.locale : undefined,
    clientVersion: typeof native.clientVersion === "string" ? native.clientVersion : undefined,
    timezoneOffsetSeconds:
      typeof native.timezoneOffsetSeconds === "number" ? native.timezoneOffsetSeconds : undefined,
    userAgent: typeof native.userAgent === "string" ? native.userAgent : undefined,
    muteUntil: typeof native.muteUntil === "number" ? native.muteUntil : undefined,
    thinking: thinking === true,
    search: search !== false,
    modelType: typeof modelType === "string" && modelType.length > 0 ? modelType : "default",
    headers: headers as Record<string, string> | undefined,
    body: body as Record<string, unknown> | undefined,
    generation: generation as GenerationOptions.Input | undefined,
    providerOptions: providerOptions as ProviderOptions | undefined,
    http: undefined,
  })
  return route.model({ id: modelID })
}

export {
  DeepSeekClient,
  extractRotateToken,
  extractShumeiDeviceIdFromCookies,
  normalizeShumeiDeviceId,
} from "./deepseek-account/client.js"
export {
  DeepSeekMutedError,
  isMutedError,
  isMuteStateActive,
  isMuteText,
  normalizeMuteUntilMs,
  parseMuteState,
} from "./deepseek-account/errors.js"
export { browserLogin, findBrowserExecutable, sessionFromBrowserState, BrowserLoginError } from "./deepseek-account/browser-login.js"
export type { BrowserLoginProgress, BrowserLoginPhase, BrowserLoginResult } from "./deepseek-account/browser-login.js"
export { importSessionInput, extractSettingsJwt } from "./deepseek-account/session-import.js"
export type { StoredSession } from "./deepseek-account/types.js"

export const _internal = { InvalidProviderOutputError }
