import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import type { FileNotFoundError, SessionNotFoundError } from "@elhadry/client/promise"
import type { ConfigInvalidError, ProviderModelNotFoundError } from "./errors"
import {
  formatModelLockedError,
  formatServerError,
  isSessionNotFoundError,
  modelLockedReason,
  parseReadableConfigInvalidError,
} from "./errors"

const InvalidRequest = Schema.TaggedStruct("InvalidRequestError", {
  kind: Schema.optional(Schema.String),
  field: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
})

const SessionNotFound = Schema.TaggedStruct("SessionNotFoundError", {
  sessionID: Schema.String,
  message: Schema.String,
})

const ProviderNotFound = Schema.TaggedStruct("ProviderNotFoundError", { providerID: Schema.String })

const FileNotFound = Schema.TaggedStruct("FileNotFoundError", { path: Schema.String, message: Schema.String })

function fill(text: string, vars?: Record<string, string | number>) {
  if (!vars) return text

  return text.replace(/{{\s*(\w+)\s*}}/g, (_, key: string) => {
    const value = vars[key]

    if (value === undefined) return ""

    return String(value)
  })
}

function useLanguageMock() {
  const dict = new Map<string, string>([
    ["error.chain.unknown", "Erro desconhecido"],
    ["error.chain.configInvalid", "Arquivo de config em {{path}} invalido"],
    ["error.chain.configInvalidWithMessage", "Arquivo de config em {{path}} invalido: {{message}}"],
    ["error.chain.modelNotFound", "Modelo nao encontrado: {{provider}}/{{model}}"],
    ["error.chain.didYouMean", "Voce quis dizer: {{suggestions}}"],
    ["error.chain.checkConfig", "Revise provider/model no config"],
  ])

  return {
    t(key: string, vars?: Record<string, string | number>) {
      const text = dict.get(key)

      if (!text) return key

      return fill(text, vars)
    },
  }
}

const language = useLanguageMock()

describe("parseReadableConfigInvalidError", () => {
  test("formats issues with file path", () => {
    const error = {
      name: "ConfigInvalidError",
      data: {
        path: "opencode.config.ts",
        issues: [
          { path: ["settings", "host"], message: "Required" },
          { path: ["mode"], message: "Invalid" },
        ],
      },
    } satisfies ConfigInvalidError

    const result = parseReadableConfigInvalidError(error, language.t)

    expect(result).toBe(
      ["Arquivo de config em opencode.config.ts invalido: settings.host: Required", "mode: Invalid"].join("\n"),
    )
  })
})

describe("formatServerError", () => {
  test.each([
    {
      name: "trimmed config message without issues",
      error: {
        name: "ConfigInvalidError",
        data: { path: "config", message: "  Bad value  " },
      } satisfies ConfigInvalidError,
      expected: "Arquivo de config em config invalido: Bad value",
    },
    {
      name: "config invalid error without a path",
      error: { name: "ConfigInvalidError", data: { message: "Missing host" } } satisfies ConfigInvalidError,
      expected: "Arquivo de config em config invalido: Missing host",
    },
    {
      name: "error message",
      error: new Error("Request failed with status 503"),
      expected: "Request failed with status 503",
    },
    {
      name: "typed server error message",
      error: FileNotFound.make({ path: "deleted.txt", message: "File not found: deleted.txt" }) satisfies FileNotFoundError,
      expected: "File not found: deleted.txt",
    },
    { name: "string error", error: "Failed to connect to server", expected: "Failed to connect to server" },
    { name: "unknown value", error: 0, expected: "Erro desconhecido" },
    {
      name: "unknown error object",
      error: { name: "ServerTimeoutError", data: { seconds: 30 } },
      expected: "Erro desconhecido",
    },
    {
      name: "provider model error",
      error: {
        name: "ProviderModelNotFoundError",
        data: { providerID: "openai", modelID: "gpt-4.1" },
      } satisfies ProviderModelNotFoundError,
      expected: ["Modelo nao encontrado: openai/gpt-4.1", "Revise provider/model no config"].join("\n"),
    },
    {
      name: "provider model error with suggestions",
      error: {
        name: "ProviderModelNotFoundError",
        data: { providerID: "x", modelID: "y", suggestions: ["x/y2", "x/y3"] },
      } satisfies ProviderModelNotFoundError,
      expected: ["Modelo nao encontrado: x/y", "Voce quis dizer: x/y2, x/y3", "Revise provider/model no config"].join(
        "\n",
      ),
    },
    {
      name: "SDK-wrapped error from cause.body",
      error: new Error("ConfigInvalidError", {
        cause: { body: { name: "ConfigInvalidError", data: { message: "Missing host" } }, status: 400 },
      }),
      expected: "Arquivo de config em config invalido: Missing host",
    },
    {
      name: "declared model locked error leaving DeepSeek Account",
      error: Object.assign(
        new Error(
          "This DeepSeek Account conversation cannot switch to another provider. Start a new conversation to use a different model.",
        ),
        InvalidRequest.make({
          kind: "model_locked",
          field: "model",
        }),
      ),
      expected:
        "This DeepSeek Account conversation cannot switch to another provider. Start a new conversation to use a different model.",
    },
    {
      name: "SDK-wrapped model locked error entering DeepSeek Account",
      error: new Error("InvalidRequestError", {
        cause: {
          body: InvalidRequest.make({
            kind: "model_locked",
            field: "model",
            message:
              "DeepSeek Account models can only be used in DeepSeek Account conversations. Start a new conversation to use DeepSeek Account.",
          }),
          status: 400,
        },
      }),
      expected:
        "DeepSeek Account models can only be used in DeepSeek Account conversations. Start a new conversation to use DeepSeek Account.",
    },
  ])("formats a $name", ({ error, expected }) => {
    expect(formatServerError(error, language.t)).toBe(expected)
  })
})

describe("model locked errors", () => {
  const fromDeepSeek = InvalidRequest.make({
    kind: "model_locked",
    field: "model",
    message:
      "This DeepSeek Account conversation cannot switch to another provider. Start a new conversation to use a different model.",
  })

  const toDeepSeek = InvalidRequest.make({
    kind: "model_locked",
    field: "model",
    message:
      "DeepSeek Account models can only be used in DeepSeek Account conversations. Start a new conversation to use DeepSeek Account.",
  })

  test("detects the lock direction in direct and wrapped errors", () => {
    expect(modelLockedReason(Object.assign(new Error(fromDeepSeek.message), fromDeepSeek))).toBe("fromDeepSeek")
    expect(modelLockedReason(new Error("InvalidRequestError", { cause: { body: toDeepSeek, status: 400 } }))).toBe(
      "toDeepSeek",
    )
    expect(modelLockedReason(new Error("InvalidRequestError", { cause: fromDeepSeek }))).toBe("fromDeepSeek")
  })

  test("ignores unrelated errors", () => {
    expect(modelLockedReason(new Error("Request failed"))).toBeUndefined()
    expect(
      modelLockedReason(
        new Error("InvalidRequestError", {
          cause: { body: InvalidRequest.make({ kind: "other", message: fromDeepSeek.message }), status: 400 },
        }),
      ),
    ).toBeUndefined()
  })

  test("uses the localized copy when the translator provides it", () => {
    const keys: string[] = []

    const translate = (key: string) => {
      keys.push(key)

      return key === "model.lock.fromDeepSeek" ? "Bloqueado" : key
    }

    expect(formatModelLockedError("fromDeepSeek", translate)).toBe("Bloqueado")
    expect(keys).toEqual(["model.lock.fromDeepSeek"])
  })
})

describe("isSessionNotFoundError", () => {
  const body = SessionNotFound.make({
    sessionID: "ses_missing",
    message: "Session not found",
  }) satisfies SessionNotFoundError

  test("matches an SDK-wrapped or direct structured error for the requested session", () => {
    expect(isSessionNotFoundError(new Error(body.message, { cause: { body, status: 404 } }), body.sessionID)).toBe(true)
    expect(isSessionNotFoundError(new Error("Unknown error", { cause: body }), body.sessionID)).toBe(true)
  })

  test("rejects errors for other sessions and other 404 responses", () => {
    expect(isSessionNotFoundError(new Error(body.message, { cause: { body, status: 404 } }), "ses_tab")).toBe(false)
    expect(
      isSessionNotFoundError(
        new Error("Provider not found", {
          cause: { body: ProviderNotFound.make({ providerID: "missing" }), status: 404 },
        }),
        "ses_tab",
      ),
    ).toBe(false)
  })
})
