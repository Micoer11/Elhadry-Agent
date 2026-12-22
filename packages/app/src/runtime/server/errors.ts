import { Option, Predicate, Schema } from "effect"

export type ConfigInvalidError = {
  name: "ConfigInvalidError"
  data: {
    path?: string
    message?: string
    issues?: Array<{ message: string; path: string[] }>
  }
}

export type ProviderModelNotFoundError = {
  name: "ProviderModelNotFoundError"
  data: {
    providerID: string
    modelID: string
    suggestions?: string[]
  }
}

const ConfigInvalidErrorSchema = Schema.Struct({
  name: Schema.Literal("ConfigInvalidError"),
  data: Schema.Struct({
    path: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    issues: Schema.optional(Schema.Array(Schema.Struct({ message: Schema.String, path: Schema.Array(Schema.String) }))),
  }),
})

const ProviderModelNotFoundErrorSchema = Schema.Struct({
  name: Schema.Literal("ProviderModelNotFoundError"),
  data: Schema.Struct({
    providerID: Schema.String,
    modelID: Schema.String,
    suggestions: Schema.optional(Schema.Array(Schema.String)),
  }),
})

const ModelLockedErrorSchema = Schema.Struct({
  _tag: Schema.Literal("InvalidRequestError"),
  kind: Schema.Literal("model_locked"),
  message: Schema.optional(Schema.String),
})

const SessionNotFoundErrorSchema = Schema.Struct({
  _tag: Schema.Literal("SessionNotFoundError"),
  sessionID: Schema.String,
})

const MessageErrorSchema = Schema.Struct({ message: Schema.String })

const decodeConfigInvalidError = Schema.decodeUnknownOption(ConfigInvalidErrorSchema)

const decodeProviderModelNotFoundError = Schema.decodeUnknownOption(ProviderModelNotFoundErrorSchema)

const decodeModelLockedError = Schema.decodeUnknownOption(ModelLockedErrorSchema)

const decodeSessionNotFoundError = Schema.decodeUnknownOption(SessionNotFoundErrorSchema)

const decodeMessageError = Schema.decodeUnknownOption(MessageErrorSchema)

type Translator = (key: string, vars?: Record<string, string | number>) => string

function tr(translator: Translator | undefined, key: string, text: string, vars?: Record<string, string | number>) {
  if (!translator) return text
  const out = translator(key, vars)

  if (!out || out === key) return text

  return out
}

export type ModelLockedReason = "fromDeepSeek" | "toDeepSeek"

const MODEL_LOCK_KEYS = {
  fromDeepSeek: "model.lock.fromDeepSeek",
  toDeepSeek: "model.lock.toDeepSeek",
} as const satisfies Record<ModelLockedReason, string>

const MODEL_LOCK_MESSAGES = {
  fromDeepSeek:
    "This DeepSeek Account conversation cannot switch to another provider. Start a new conversation to use a different model.",
  toDeepSeek:
    "DeepSeek Account models can only be used in DeepSeek Account conversations. Start a new conversation to use DeepSeek Account.",
} as const satisfies Record<ModelLockedReason, string>

function parseModelLockedError<Input>(error: Input): { reason: ModelLockedReason; message?: string } | undefined {
  for (const candidate of [error, unwrapNamedError(error)]) {
    const decoded = decodeModelLockedError(candidate)

    if (Option.isNone(decoded)) continue

    const { message } = decoded.value

    const reason: ModelLockedReason | undefined = message?.includes("cannot switch to another provider")
      ? "fromDeepSeek"
      : message?.includes("can only be used in DeepSeek Account")
        ? "toDeepSeek"
        : undefined

    if (reason) return { reason, message }
  }
}

export function modelLockedReason<Input>(error: Input) {
  return parseModelLockedError(error)?.reason
}

export function formatModelLockedError(reason: ModelLockedReason, translate?: Translator, fallback?: string) {
  return tr(translate, MODEL_LOCK_KEYS[reason], fallback || MODEL_LOCK_MESSAGES[reason])
}

export function formatServerError<Input>(error: Input, translate?: Translator, fallback?: string) {
  const locked = parseModelLockedError(error)

  if (locked) return formatModelLockedError(locked.reason, translate, locked.message)

  const unwrapped = unwrapNamedError(error)

  if (isConfigInvalidErrorLike(unwrapped)) return parseReadableConfigInvalidError(unwrapped, translate)

  if (isProviderModelNotFoundErrorLike(unwrapped)) return parseReadableProviderModelNotFoundError(unwrapped, translate)

  const message = decodeMessageError(unwrapped)

  if (Option.isSome(message) && message.value.message) return message.value.message

  if (error instanceof Error && error.message) return error.message

  if (Predicate.isString(error) && error) return error

  if (fallback) return fallback

  return tr(translate, "error.chain.unknown", "Unknown error")
}

function unwrapNamedError<Input>(error: Input) {
  if (!(error instanceof Error) || !error.cause || !Predicate.isObjectKeyword(error.cause)) return error

  if (Predicate.hasProperty(error.cause, "body")) return error.cause.body

  return error.cause
}

// Client-synthesized session not-found errors share one constructor and
// predicate so the message contract cannot drift between route session
// resolution (session-resolution.ts) and not-found fallback matching (session.tsx).
const sessionNotFoundMessage = (sessionID: string) => `Session not found: ${sessionID}`

export function sessionNotFoundError(sessionID: string) {
  return new Error(sessionNotFoundMessage(sessionID))
}

export function isLocalSessionNotFoundError<Input>(error: Input, sessionID: string) {
  return error instanceof Error && error.message === sessionNotFoundMessage(sessionID)
}

export function isSessionNotFoundError<Input>(error: Input, sessionID: string) {
  const decoded = decodeSessionNotFoundError(unwrapNamedError(error))

  return Option.isSome(decoded) && decoded.value.sessionID === sessionID
}

function isConfigInvalidErrorLike(error: unknown): error is ConfigInvalidError {
  return Option.isSome(decodeConfigInvalidError(error))
}

function isProviderModelNotFoundErrorLike(error: unknown): error is ProviderModelNotFoundError {
  return Option.isSome(decodeProviderModelNotFoundError(error))
}

export function parseReadableConfigInvalidError(errorInput: ConfigInvalidError, translator?: Translator) {
  const file = errorInput.data.path && errorInput.data.path !== "config" ? errorInput.data.path : "config"
  const detail = errorInput.data.message?.trim() ?? ""

  const issues = (errorInput.data.issues ?? [])
    .map((issue) => {
      const msg = issue.message.trim()

      if (!issue.path.length) return msg

      return `${issue.path.join(".")}: ${msg}`
    })
    .filter(Boolean)

  const msg = issues.length ? issues.join("\n") : detail

  if (!msg) return tr(translator, "error.chain.configInvalid", `Config file at ${file} is invalid`, { path: file })

  return tr(translator, "error.chain.configInvalidWithMessage", `Config file at ${file} is invalid: ${msg}`, {
    path: file,
    message: msg,
  })
}

function parseReadableProviderModelNotFoundError(errorInput: ProviderModelNotFoundError, translator?: Translator) {
  const p = errorInput.data.providerID.trim()
  const m = errorInput.data.modelID.trim()
  const list = (errorInput.data.suggestions ?? []).map((v) => v.trim()).filter(Boolean)
  const body = tr(translator, "error.chain.modelNotFound", `Model not found: ${p}/${m}`, { provider: p, model: m })
  const tail = tr(translator, "error.chain.checkConfig", "Check your config (elhadry.json) provider/model names")

  if (list.length) {
    const suggestions = list.slice(0, 5).join(", ")

    return [body, tr(translator, "error.chain.didYouMean", `Did you mean: ${suggestions}`, { suggestions }), tail].join(
      "\n",
    )
  }

  return [body, tail].join("\n")
}
