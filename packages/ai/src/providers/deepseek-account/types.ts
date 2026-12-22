/** Shared types for the DeepSeek Web Bridge. */

export interface DeepSeekConfig {
  /** Value of `JSON.parse(localStorage.userToken).value` from chat.deepseek.com. */
  token: string;
  /** `deepseek-device-id:chat` from localStorage. Generated when omitted. */
  deviceId?: string;
  /** `__ds_remote_feature_did` from localStorage (used for client settings). Generated when omitted. */
  did?: string;
  /** SmAntiFraud device id (`B` + `.thumbcache_*` localStorage value). Optional. */
  shumeiDeviceId?: string | null;
  /** Optional raw `Cookie` header value (the web API normally works without it). */
  cookies?: string;
  /** Raw value of localStorage `settingsJwt` (stored for completeness; not required). */
  settingsJwt?: string | null;
  /** Defaults to https://chat.deepseek.com */
  baseUrl?: string;
  /** Defaults to en_US */
  locale?: string;
  /** Defaults to 2.10.2 */
  clientVersion?: string;
  /** Local UTC offset in seconds (e.g. +7200 for UTC+2). Computed from the machine clock if omitted. */
  timezoneOffsetSeconds?: number;
  /** Optional custom User-Agent. */
  userAgent?: string;
}

/** A session config persisted on disk (`.local/session.json`). */
export interface StoredSession extends DeepSeekConfig {
  savedAt?: string;
  source?: string;
  userInfo?: Record<string, unknown>;
}

export interface ApiEnvelope<T = unknown> {
  code: number;
  msg: string;
  data: {
    biz_code: number;
    biz_msg: string;
    biz_data: T;
    biz_toast?: unknown;
  } | null;
  toast?: { content?: string; [key: string]: unknown } | null;
}

export interface ChatSession {
  id: string;
  title: string | null;
  title_type?: string;
  model_type?: string;
  pinned?: boolean;
  updated_at?: number;
  seq_id?: number;
  agent?: string;
  version?: number;
  is_empty?: boolean;
  current_message_id?: number | null;
  inserted_at?: number;
  [key: string]: unknown;
}

export interface MessageReference {
  id?: string;
  title?: string;
  url?: string;
  snippet?: string;
  site_name?: string;
  [key: string]: unknown;
}

export interface MessageFragment {
  id?: number;
  type: string; // RESPONSE, THINK, REQUEST, SEARCH, SEARCH_RESULT, ... (server-defined)
  content?: string;
  references?: MessageReference[];
  elapsed_secs?: number | null;
  stage_id?: number;
  [key: string]: unknown;
}

export interface ChatMessage {
  message_id: number;
  parent_id: number | null;
  model?: string;
  role: 'USER' | 'ASSISTANT' | string;
  thinking_enabled?: boolean;
  ban_edit?: boolean;
  ban_regenerate?: boolean;
  status?: string; // WIP | FINISHED | INCOMPLETE ...
  quasi_status?: string;
  incomplete_message?: unknown;
  accumulated_token_usage?: number;
  feedback?: unknown;
  inserted_at?: number;
  search_enabled?: boolean;
  fragments: MessageFragment[];
  has_pending_fragment?: boolean;
  auto_continue?: boolean;
  search_triggered?: boolean | null;
  extra_search_providers?: unknown[] | null;
  conversation_mode?: string;
  usage_breakdown?: UsageBreakdown | null;
  [key: string]: unknown;
}

export interface UsageBreakdown {
  title?: string;
  description?: string;
  badges?: Array<{ text?: string; style?: string }>;
  cost?: Array<{ value?: string; currency?: string }>;
  sections?: Array<{ items?: Array<Record<string, unknown>> }>;
  footer?: { text?: string; progress?: number };
  [key: string]: unknown;
}

export interface HistoryResponse {
  chat_session: ChatSession;
  chat_messages: ChatMessage[];
  cache_control?: string;
  cache_reset_at?: number;
  [key: string]: unknown;
}

export interface ChatMuteInfo {
  mute_until?: number | string | null;
  msg?: string | null;
  [key: string]: unknown;
}

export interface ChatStatus {
  generated_at?: number;
  /** Current API shape: `null` when not muted, otherwise `{ mute_until, msg }`. */
  mute?: ChatMuteInfo | null;
  /** Legacy shape still returned by some endpoints. */
  is_muted?: number | boolean;
  mute_until?: number | string | null;
  msg?: string | null;
  quotas?: unknown[];
  [key: string]: unknown;
}

export interface CurrentUser {
  id: string;
  token?: string;
  email?: string;
  mobile_number?: string;
  area_code?: string;
  status?: number;
  id_profile?: Record<string, unknown>;
  chat?: ChatStatus | null;
  [key: string]: unknown;
}

export interface CheckDeviceData {
  /** Replacement web token when DeepSeek rotated the session; `null` when unchanged. */
  rotate?: null | string | { token?: string | null; [key: string]: unknown };
  [key: string]: unknown;
}

export interface ModelConfig {
  model_type: string;
  name: string;
  description?: string;
  enabled?: boolean;
  is_default?: boolean;
  switchable?: boolean;
  welcome_msg?: string;
  think_feature?: Record<string, unknown> | null;
  search_feature?: Record<string, unknown> | null;
  input_character_limit?: number;
  [key: string]: unknown;
}

export interface SessionListPage {
  sessions: ChatSession[];
  hasMore: boolean;
}

export interface ChatCompletionOptions {
  /** Enable Deep Thinking (THINK fragments). */
  thinking?: boolean;
  /** Enable web search. */
  search?: boolean;
  /** Model type such as "default" (Instant). */
  modelType?: string;
  /**
   * Parent message id. When omitted, the bridge fetches the session history and
   * uses `chat_session.current_message_id` (or the last assistant message id).
   * Pass `null` explicitly to start a new root branch / empty session.
   */
  parentMessageId?: number | null;
  /** Uploaded file ids (from uploadFile/waitForFile) to attach to the user message. */
  refFileIds?: string[];
  action?: string | null;
  preempt?: boolean;
  source?: string;
  /** Pre-computed base64 `x-ds-pow-response`; otherwise a challenge is fetched and solved. */
  powResponse?: string;
  /** Overrides config.shumeiDeviceId for this request. */
  shumeiDeviceId?: string | null;
  signal?: AbortSignal;
  /** Called for every meaningful streaming update. */
  onEvent?: (event: DeepSeekStreamEvent) => void;
}

export interface WaitForFilesOptions {
  /** Delay between `fetch_files` polls. Defaults to 3000ms (like the web client). */
  pollMs?: number;
  /** Maximum time to wait for parsing. Defaults to 180000ms. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Called after every poll with the latest normalized file objects. */
  onPoll?: (files: DeepSeekFileInfo[]) => void;
}

export interface UploadFileObjectInput {
  data: Buffer | Uint8Array | string;
  fileName: string;
  contentType?: string;
}

/**
 * Input for `uploadFile`: either a local file path, or an in-memory object.
 * In-memory data can come from any agent/tool without touching the disk.
 */
export type UploadFileInput = string | UploadFileObjectInput;

export interface UploadFileOptions {
  modelType?: string;
  thinking?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Overrides the file name derived from the path / input object. */
  fileName?: string;
  /** Overrides the MIME type derived from the extension / input object. */
  contentType?: string;
  /** Pre-computed PoW header (mainly for tests / raw protocol use). */
  powResponse?: string;
  /** Max upload size in bytes accepted by the client before calling the API. */
  maxFileSizeBytes?: number;
}

/** Normalized DeepSeek file object returned by upload / fetch_files / history. */
export interface DeepSeekFileInfo {
  id: string;
  signedPath: string | null;
  fileName: string;
  /** PENDING | PARSING | SUCCESS | FAILED | CONTENT_FILTER | CONTENT_TOO_LONG | CANCELLED | CONTENT_EMPTY | ... */
  status: string;
  retryable: boolean;
  fileSize: number;
  auditResult: 'pass' | 'reject' | 'unknown' | null;
  insertedAt: number;
  updatedAt: number;
  tokenUsage: number;
  errorCode: number | null;
  fromShare: boolean;
  isImage: boolean;
  width?: number;
  height?: number;
}

export interface CompletionResult {
  sessionId: string;
  requestMessageId: number | null;
  responseMessageId: number | null;
  modelType: string | null;
  messageId: number | null;
  parentId: number | null;
  status: string;
  text: string;
  thinking: string;
  fragments: MessageFragment[];
  references: MessageReference[];
  title: string | null;
  tokenUsage: number | null;
  usageBreakdown: UsageBreakdown | null;
  /** Full reconstructed `response` object as sent by the server. */
  response: ChatMessage | null;
  /** Raw semantic events (useful for debugging). */
  events: Array<{ event: string; data: any }>;
  powDurationMs?: number;
  aborted?: boolean;
  error?: { code?: number; message: string };
}

export interface ReadyEventData {
  requestMessageId: number;
  responseMessageId: number;
  modelType: string | null;
}

export type DeepSeekStreamEvent =
  | { type: 'ready'; data: ReadyEventData }
  | {
      type: 'delta';
      /** Newly appended thinking text (empty when unchanged). */
      thinkingDelta: string;
      /** Newly appended answer text (empty when unchanged). */
      contentDelta: string;
      thinking: string;
      content: string;
      response: ChatMessage;
      raw: any;
    }
  | { type: 'title'; title: string }
  | { type: 'session_updated'; updatedAt: number }
  | { type: 'chat_status'; data: any }
  | { type: 'close'; clickBehavior: string; autoResume: boolean }
  | { type: 'finish' }
  | { type: 'hint'; data: { type?: string; content?: string; clearResponse?: boolean; finishReason?: string | null; clickBehavior?: string } }
  | { type: 'toast'; data: any }
  | { type: 'unknown'; event: string; data: any };

// ---------------------------------------------------------------------------
// Prompt-based tool calling / agent types (works on top of the plain web chat)
// ---------------------------------------------------------------------------

export interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
  /** Optional fixed result for GUI experiments / mocks (non-standard extension). */
  mock_result?: unknown;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  raw: string;
}

export interface ToolResult {
  callId: string;
  name: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export type ToolHandler = (args: Record<string, unknown>) => unknown | Promise<unknown>;
export type ToolHandlerMap = Record<string, ToolHandler>;

export interface AgentConfig {
  system?: string;
  tools?: ToolDefinition[];
  maxSteps?: number;
}

export interface AgentToolStep {
  step: number;
  assistantText: string;
  thinking?: string;
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
  messageId?: number | null;
}

export interface AgentRunResult {
  sessionId: string;
  finalText: string;
  finalThinking: string;
  steps: AgentToolStep[];
  totalModelCalls: number;
  title?: string | null;
  aborted?: boolean;
}
