import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { ai, LLMClient, Message, SystemPart, ToolDefinition } from "../../src/effect.js"
import * as DeepSeekAccount from "../../src/providers/deepseek-account.js"
import {
  DeepSeekClient,
  extractRotateToken,
  extractShumeiDeviceIdFromCookies,
  normalizeShumeiDeviceId,
  throwIfEnvelopeError,
  type CheckDeviceResult,
} from "../../src/providers/deepseek-account/client.js"
import { sessionFromBrowserState } from "../../src/providers/deepseek-account/browser-login.js"
import {
  DeepSeekApiError,
  DeepSeekAuthError,
  DeepSeekMutedError,
  isMuteText,
  normalizeMuteUntilMs,
  parseMuteState,
} from "../../src/providers/deepseek-account/errors.js"
import { parseToolCalls, partialToolSyntaxLength } from "../../src/providers/deepseek-account/tools.js"
import type { ChatCompletionOptions, ChatStatus, CompletionResult } from "../../src/providers/deepseek-account/types.js"
import { it } from "../lib/effect.js"
import { dynamicResponse } from "../lib/http.js"

const runtime = dynamicResponse(() => Effect.die(new Error("DeepSeek Account tests must not perform HTTP requests")))
const model = DeepSeekAccount.model("deepseek-flash", { token: "test-token", baseURL: "https://deepseek.test" })
const thinkingModel = DeepSeekAccount.model("deepseek-flash", {
  token: "test-token",
  baseURL: "https://deepseek.test",
  thinking: true,
})

const SHUMEI_RAW = "RxHwUMmqLYawDamzIEv58rX/PLwZaHSbyF94/jD1kxE/xgdbhae0Ri0gVyc9HPRPM9fid175cyq3sSg59GMMwQ=="
const SHUMEI_ID = `B${SHUMEI_RAW}`
const SHUMEI_SMID_V2 = "202612190657532b0bbca78ed504ace4aee06c9754414b00f3c64de6101bce0"

const tool = (name: string, description: string) =>
  ToolDefinition.make({
    name,
    description,
    inputSchema: { type: "object", properties: {} },
  })

const readTool = tool("read", "Read a file")
const betaTool = tool("beta_tool", "Beta helper")

interface Sent {
  readonly sessionId: string
  readonly prompt: string
  readonly options: ChatCompletionOptions
}

let sent: Sent[]
let created: string[]
let deleted: string[]
let nextSession: number
let nextMessage: number
const sessions = new Set<string>()

let regenerated: Array<{ sessionId: string; childMessageId: number; options: ChatCompletionOptions }>
let regenerateImpl:
  | ((sessionId: string, childMessageId: number, options: ChatCompletionOptions) => Promise<CompletionResult>)
  | undefined

const originals = {
  createSession: DeepSeekClient.prototype.createSession,
  chatCompletion: DeepSeekClient.prototype.chatCompletion,
  regenerate: DeepSeekClient.prototype.regenerate,
  deleteSession: DeepSeekClient.prototype.deleteSession,
  checkDevice: DeepSeekClient.prototype.checkDevice,
  getStatus: DeepSeekClient.prototype.getStatus,
}

let deviceChecks: number
let statusChecks: number
let checkDeviceImpl:
  | ((this: DeepSeekClient) => Promise<CheckDeviceResult>)
  | undefined
let statusImpl: (() => Promise<ChatStatus>) | undefined

let tokenCounter = 0

function accountModel(extra: Partial<DeepSeekAccount.Settings> = {}) {
  tokenCounter += 1
  return DeepSeekAccount.model("deepseek-flash", {
    token: `test-token-${tokenCounter}`,
    baseURL: "https://deepseek.test",
    deviceId: `test-device-${tokenCounter}`,
    ...extra,
  })
}

function collectEvents() {
  const events: DeepSeekAccount.DeepSeekAccountEvent[] = []
  const unsubscribe = DeepSeekAccount.onDeepSeekAccountEvent((event) => events.push(event))
  return { events, unsubscribe }
}

function completion(sessionId: string, messageId: number, text: string): CompletionResult {
  return {
    sessionId,
    requestMessageId: messageId - 1,
    responseMessageId: messageId,
    modelType: "default",
    messageId,
    parentId: null,
    status: "FINISHED",
    text,
    thinking: "",
    fragments: [],
    references: [],
    title: null,
    tokenUsage: null,
    usageBreakdown: null,
    response: null,
    events: [],
  }
}

beforeEach(() => {
  sent = []
  created = []
  deleted = []
  regenerated = []
  regenerateImpl = undefined
  nextSession = 1
  nextMessage = 1000
  deviceChecks = 0
  statusChecks = 0
  checkDeviceImpl = undefined
  statusImpl = undefined
  DeepSeekClient.prototype.checkDevice = async function () {
    deviceChecks += 1
    if (checkDeviceImpl) return checkDeviceImpl.call(this)
    return { rotated: false, token: this.token }
  }
  DeepSeekClient.prototype.getStatus = async function () {
    statusChecks += 1
    if (statusImpl) return statusImpl()
    return {}
  }
  DeepSeekClient.prototype.createSession = async function () {
    const id = `remote-${nextSession++}`
    created.push(id)
    return { id, title: null }
  }
  DeepSeekClient.prototype.chatCompletion = async function (
    sessionId: string,
    prompt: string,
    options: ChatCompletionOptions = {},
  ): Promise<CompletionResult> {
    sent.push({ sessionId, prompt, options })
    const messageId = nextMessage++
    return {
      sessionId,
      requestMessageId: messageId - 1,
      responseMessageId: messageId,
      modelType: "default",
      messageId,
      parentId: null,
      status: "FINISHED",
      text: `Reply ${sent.length}`,
      thinking: "",
      fragments: [],
      references: [],
      title: null,
      tokenUsage: null,
      usageBreakdown: null,
      response: null,
      events: [],
    }
  }
  DeepSeekClient.prototype.regenerate = async function (
    sessionId: string,
    childMessageId: number,
    options: ChatCompletionOptions = {},
  ): Promise<CompletionResult> {
    regenerated.push({ sessionId, childMessageId, options })
    if (regenerateImpl) return regenerateImpl(sessionId, childMessageId, options)
    return completion(sessionId, nextMessage++, `Regenerated ${sessionId}`)
  }
  DeepSeekClient.prototype.deleteSession = async function (sessionId: string) {
    deleted.push(sessionId)
  }
})

afterEach(() => {
  DeepSeekClient.prototype.createSession = originals.createSession
  DeepSeekClient.prototype.chatCompletion = originals.chatCompletion
  DeepSeekClient.prototype.regenerate = originals.regenerate
  DeepSeekClient.prototype.deleteSession = originals.deleteSession
  DeepSeekClient.prototype.checkDevice = originals.checkDevice
  DeepSeekClient.prototype.getStatus = originals.getStatus
  for (const sessionID of sessions) DeepSeekAccount.clearDeepSeekAccountMapping(sessionID)
  sessions.clear()
})

function run(input: {
  readonly sessionID: string
  readonly kind?: string
  readonly system?: string | ReadonlyArray<string>
  readonly messages: ReadonlyArray<Message>
  readonly tools?: ReadonlyArray<ToolDefinition>
  readonly selectedModel?: typeof model
}) {
  sessions.add(input.sessionID)
  const system =
    input.system === undefined
      ? undefined
      : typeof input.system === "string"
        ? input.system
        : input.system.map((text) => SystemPart.make(text))
  return LLMClient.generate(
    ai.request({
      model: input.selectedModel ?? model,
      system,
      messages: input.messages,
      tools: input.tools,
      http: {
        headers: {
          "x-opencode-session-id": input.sessionID,
          "x-deepseek-kind": input.kind ?? "primary",
        },
      },
    }),
  ).pipe(Effect.provide(runtime))
}

describe("DeepSeek Account dynamic instructions", () => {
  test("effectiveSystemInstructions folds system updates in order and ignores non-text system messages", () => {
    const deltaA = Message.system("New skills are available:\n  <skill><id>a</id></skill>")
    const deltaB = Message.system("Instructions for the following MCP servers are no longer available: docs.")
    const combined = DeepSeekAccount.effectiveSystemInstructions("Base", [
      deltaA,
      Message.user("hello"),
      Message.effort({ effort: "high" }),
      deltaB,
      Message.assistant("ok"),
    ])

    expect(combined).toContain("Base")
    expect(combined).toContain("[INSTRUCTION UPDATES]")
    expect(combined.indexOf("New skills")).toBeLessThan(combined.indexOf("no longer available"))
    expect(combined).not.toContain("hello")
    expect(combined).not.toContain("ok")
    expect(DeepSeekAccount.effectiveSystemInstructions("Base", [Message.user("hello")])).toBe("Base")
    const afterStart = DeepSeekAccount.effectiveSystemInstructions("Base", [deltaA, deltaB], 1)
    expect(afterStart).not.toContain("New skills")
    expect(afterStart).toContain("no longer available")
  })

  it.effect("folds skill updates into system_update and keeps unchanged turns lean", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_skill_update"
      const baseSystem = "You are Elhadry Agent."
      const skillList =
        "Skills provide specialized instructions.\n<available_skills>\n  <skill>\n    <id>alpha</id>\n    <name>Alpha</name>\n    <description>Alpha skill</description>\n  </skill>\n</available_skills>"
      const skillDelta =
        "New skills are available in addition to those previously listed:\n  <skill>\n    <id>beta</id>\n    <name>Beta</name>\n    <description>Beta skill</description>\n  </skill>"

      yield* run({
        sessionID,
        system: [baseSystem, skillList],
        messages: [Message.user("Hello")],
        tools: [readTool],
      })

      expect(created).toEqual(["remote-1"])
      expect(sent).toHaveLength(1)
      const first = sent[0]!
      expect(first.sessionId).toBe("remote-1")
      expect(first.options.parentMessageId).toBeNull()
      expect(first.options.search).toBe(true)
      expect(first.options.thinking).toBe(false)
      expect(first.prompt).toContain("<system_instructions>")
      expect(first.prompt).toContain(baseSystem)
      expect(first.prompt).toContain("<id>alpha</id>")
      expect(first.prompt).toContain("- read: Read a file")
      expect(first.prompt).toContain("<user_message>\nHello\n</user_message>")

      yield* run({
        sessionID,
        system: [baseSystem, skillList],
        messages: [Message.user("Hello"), Message.assistant("Reply 1"), Message.user("Second")],
        tools: [readTool],
      })

      expect(sent).toHaveLength(2)
      const second = sent[1]!
      expect(second.sessionId).toBe("remote-1")
      expect(second.options.parentMessageId).toBe(1000)
      expect(second.prompt).toBe("Second")

      yield* run({
        sessionID,
        system: [baseSystem, skillList],
        messages: [
          Message.user("Hello"),
          Message.assistant("Reply 1"),
          Message.user("Second"),
          Message.assistant("Reply 2"),
          Message.system(skillDelta),
          Message.user("Use the new skill"),
        ],
        tools: [readTool],
      })

      expect(sent).toHaveLength(3)
      const third = sent[2]!
      expect(third.sessionId).toBe("remote-1")
      expect(third.prompt).toContain("<system_update>")
      expect(third.prompt).toContain("[INSTRUCTION UPDATES]")
      expect(third.prompt).toContain(baseSystem)
      expect(third.prompt).toContain("<id>alpha</id>")
      expect(third.prompt).toContain(skillDelta)
      expect(third.prompt).toContain("- read: Read a file")
      expect(third.prompt).toContain("<user_message>\nUse the new skill\n</user_message>")
      expect(third.prompt).not.toContain("Second")
      expect(third.prompt).not.toContain("Reply 2")

      const afterDelta = DeepSeekAccount.getDeepSeekAccountMapping(sessionID)
      expect(afterDelta).toMatchObject({ remoteSessionId: "remote-1", initialized: true, sentUpTo: 6 })
      expect(afterDelta?.signature).toBeDefined()

      yield* run({
        sessionID,
        system: [baseSystem, skillList],
        messages: [
          Message.user("Hello"),
          Message.assistant("Reply 1"),
          Message.user("Second"),
          Message.assistant("Reply 2"),
          Message.system(skillDelta),
          Message.user("Use the new skill"),
          Message.assistant("Reply 3"),
          Message.user("After the update"),
        ],
        tools: [readTool],
      })

      expect(sent).toHaveLength(4)
      const fourth = sent[3]!
      expect(fourth.prompt).toBe("After the update")
      expect(created).toEqual(["remote-1"])
      expect(deleted).toEqual([])
    }),
  )

  it.effect("sends MCP instruction and tool changes in system updates and drops removed tools", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_mcp_update"
      const docsTool = tool("docs_search", "Search documentation")
      const docsDelta =
        'New MCP server instructions are available in addition to those previously listed:\n  <server name="docs">\n    Use docs carefully.\n  </server>'
      const removalDelta = "Instructions for the following MCP servers are no longer available: docs."

      yield* run({
        sessionID,
        system: ["Base"],
        messages: [Message.user("Start")],
        tools: [readTool],
      })
      expect(sent[0]!.prompt).not.toContain("docs_search")

      // Tool-only change: a newly connected MCP server changes the advertised tools even before its instructions arrive.
      yield* run({
        sessionID,
        system: ["Base"],
        messages: [Message.user("Start"), Message.assistant("Reply 1"), Message.user("Tool only")],
        tools: [readTool, docsTool],
      })

      expect(sent).toHaveLength(2)
      const toolOnly = sent[1]!
      expect(toolOnly.prompt).toContain("<system_update>")
      expect(toolOnly.prompt).not.toContain("[INSTRUCTION UPDATES]")
      expect(toolOnly.prompt).toContain("- docs_search: Search documentation")
      expect(toolOnly.prompt).toContain("- read: Read a file")
      expect(toolOnly.prompt).toContain("<user_message>\nTool only\n</user_message>")
      expect(toolOnly.prompt).not.toContain("Start")

      yield* run({
        sessionID,
        system: ["Base"],
        messages: [
          Message.user("Start"),
          Message.assistant("Reply 1"),
          Message.user("Tool only"),
          Message.assistant("Reply 2"),
          Message.system(docsDelta),
          Message.user("Search docs"),
        ],
        tools: [readTool, docsTool],
      })

      expect(sent).toHaveLength(3)
      const withInstructions = sent[2]!
      expect(withInstructions.prompt).toContain("<system_update>")
      expect(withInstructions.prompt).toContain("[INSTRUCTION UPDATES]")
      expect(withInstructions.prompt).toContain(docsDelta)
      expect(withInstructions.prompt).toContain("- docs_search: Search documentation")
      expect(withInstructions.prompt).toContain("<user_message>\nSearch docs\n</user_message>")
      expect(withInstructions.prompt).not.toContain("Tool only")

      yield* run({
        sessionID,
        system: ["Base"],
        messages: [
          Message.user("Start"),
          Message.assistant("Reply 1"),
          Message.user("Tool only"),
          Message.assistant("Reply 2"),
          Message.system(docsDelta),
          Message.user("Search docs"),
          Message.assistant("Reply 3"),
          Message.system(removalDelta),
          Message.user("Stop searching docs"),
        ],
        tools: [readTool],
      })

      expect(sent).toHaveLength(4)
      const removed = sent[3]!
      expect(removed.sessionId).toBe("remote-1")
      expect(removed.prompt).toContain("<system_update>")
      expect(removed.prompt).toContain(removalDelta)
      expect(removed.prompt).toContain("- read: Read a file")
      expect(removed.prompt).not.toContain("- docs_search:")
      expect(removed.prompt).toContain("<user_message>\nStop searching docs\n</user_message>")
      expect(removed.prompt).not.toContain("Search docs\n")
    }),
  )

  it.effect("rotation bootstraps a fresh remote chat with current instructions and tools", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_rotation"
      const baseSystem = "Base instructions"
      const skillList =
        "Skills provide specialized instructions.\n<available_skills>\n  <skill>\n    <id>alpha</id>\n    <name>Alpha</name>\n    <description>Alpha skill</description>\n  </skill>\n</available_skills>"
      const betaDelta =
        "New skills are available in addition to those previously listed:\n  <skill>\n    <id>beta</id>\n    <name>Beta</name>\n    <description>Beta skill</description>\n  </skill>"

      yield* run({
        sessionID,
        system: [baseSystem, skillList],
        messages: [Message.user("First question")],
        tools: [readTool],
      })
      expect(created).toEqual(["remote-1"])

      const checkpoint = Message.user(
        "<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.\n\n<summary>\nSummary of first question.\n</summary>\n</conversation-checkpoint>",
      )
      yield* run({
        sessionID,
        system: [baseSystem, skillList],
        messages: [checkpoint, Message.system(betaDelta), Message.user("Continue with beta")],
        tools: [readTool, betaTool],
      })

      expect(created).toEqual(["remote-1", "remote-2"])
      expect(sent).toHaveLength(2)
      const rotated = sent[1]!
      expect(rotated.sessionId).toBe("remote-2")
      expect(rotated.options.parentMessageId).toBeNull()
      expect(rotated.prompt).toContain("<system_instructions>")
      expect(rotated.prompt).toContain(baseSystem)
      expect(rotated.prompt).toContain("<id>alpha</id>")
      expect(rotated.prompt).toContain("[INSTRUCTION UPDATES]")
      expect(rotated.prompt).toContain(betaDelta)
      expect(rotated.prompt).toContain("<id>beta</id>")
      expect(rotated.prompt).toContain("- beta_tool: Beta helper")
      expect(rotated.prompt).toContain("- read: Read a file")
      expect(rotated.prompt).toContain("Summary of first question.")
      expect(rotated.prompt).toContain("Continue with beta")
      expect(rotated.prompt).not.toContain("System:")
      expect(rotated.prompt).not.toContain("First question")
      expect(deleted).toEqual(["remote-1"])
      const mapping = DeepSeekAccount.getDeepSeekAccountMapping(sessionID)
      expect(mapping).toMatchObject({ remoteSessionId: "remote-2", initialized: true, sentUpTo: 3 })
      expect(mapping?.lastCompactionKey).toBeDefined()
    }),
  )

  it.effect("ephemeral requests fold updates and delete their remote chat", () =>
    Effect.gen(function* () {
      const generatedSession = "ses_deepseek_generate"
      const gammaDelta =
        "New skills are available in addition to those previously listed:\n  <skill>\n    <id>gamma</id>\n    <name>Gamma</name>\n    <description>Gamma skill</description>\n  </skill>"

      yield* run({
        sessionID: generatedSession,
        kind: "generate",
        system: ["Base instructions"],
        messages: [Message.user("Earlier context"), Message.system(gammaDelta), Message.user("Write a haiku")],
        tools: [readTool],
      })

      expect(created).toEqual(["remote-1"])
      expect(sent).toHaveLength(1)
      const generated = sent[0]!
      expect(generated.sessionId).toBe("remote-1")
      expect(generated.options.parentMessageId).toBeNull()
      expect(generated.prompt).toContain("<system_instructions>")
      expect(generated.prompt).toContain("Base instructions")
      expect(generated.prompt).toContain("[INSTRUCTION UPDATES]")
      expect(generated.prompt).toContain(gammaDelta)
      expect(generated.prompt).toContain("- read: Read a file")
      expect(generated.prompt).toContain(
        "<user_message>\nUser:\nEarlier context\n\nUser:\nWrite a haiku\n</user_message>",
      )
      expect(generated.prompt).not.toContain("System:")
      expect(deleted).toEqual(["remote-1"])
      expect(DeepSeekAccount.getDeepSeekAccountMapping(generatedSession)).toBeUndefined()
    }),
  )

  it.effect("refreshes full effective instructions when the token budget is due", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_refresh"
      const baseSystem = "Base instructions"
      const skillList =
        "Skills provide specialized instructions.\n<available_skills>\n  <skill>\n    <id>alpha</id>\n    <name>Alpha</name>\n    <description>Alpha skill</description>\n  </skill>\n</available_skills>"
      const betaDelta =
        "New skills are available in addition to those previously listed:\n  <skill>\n    <id>beta</id>\n    <name>Beta</name>\n    <description>Beta skill</description>\n  </skill>"
      const messages = [
        Message.user("Hello"),
        Message.assistant("Reply 1"),
        Message.system(betaDelta),
        Message.user("Second"),
      ]

      yield* run({
        sessionID,
        system: [baseSystem, skillList],
        messages: [Message.user("Hello")],
        tools: [readTool],
      })
      yield* run({ sessionID, system: [baseSystem, skillList], messages, tools: [readTool] })

      const mapping = DeepSeekAccount.getDeepSeekAccountMapping(sessionID)!
      expect(mapping.tokensSinceRefresh).toBeLessThan(DeepSeekAccount.INSTRUCTIONS_REFRESH_TOKENS)
      DeepSeekAccount.setDeepSeekAccountMapping(sessionID, {
        ...mapping,
        tokensSinceRefresh: DeepSeekAccount.INSTRUCTIONS_REFRESH_TOKENS,
      })

      yield* run({
        sessionID,
        system: [baseSystem, skillList],
        messages: [...messages, Message.assistant("Reply 2"), Message.user("Third")],
        tools: [readTool],
      })

      expect(sent).toHaveLength(3)
      const refresh = sent[2]!
      expect(refresh.sessionId).toBe("remote-1")
      expect(refresh.prompt).toContain("<system_update>")
      expect(refresh.prompt).toContain(baseSystem)
      expect(refresh.prompt).toContain("<id>alpha</id>")
      expect(refresh.prompt).toContain("[INSTRUCTION UPDATES]")
      expect(refresh.prompt).toContain(betaDelta)
      expect(refresh.prompt).toContain("- read: Read a file")
      expect(refresh.prompt).toContain("<user_message>\nThird\n</user_message>")
      expect(refresh.prompt).not.toContain("Second")
      const refreshed = DeepSeekAccount.getDeepSeekAccountMapping(sessionID)!
      expect(refreshed.signature).toBe(mapping.signature)
      expect(refreshed.sentUpTo).toBe(6)
    }),
  )
})

describe("DeepSeek Account tools and session identity", () => {
  test("parses native DSML calls, JSON tool calls, and holds partial markers while streaming", () => {
    const dsml = [
      "<\uFF5C\uFF5CDSML\uFF5C\uFF5C calls>",
      '<\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke name="write">',
      '<\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter name="path" string="true">C:\\Users\\DELL\\Desktop\\بيثون كرافت\\main.py</\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter>',
      '<\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter name="content" string="true">for number in range(1, 11):\n    print(number)</\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter>',
      "</\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke>",
      "</\uFF5C\uFF5CDSML\uFF5C\uFF5C calls>",
    ].join("\n")
    const parsed = parseToolCalls(`Sure.\n${dsml}\n`)
    expect(parsed.foundToolSyntax).toBe(true)
    expect(parsed.errors).toEqual([])
    expect(parsed.calls).toHaveLength(1)
    expect(parsed.calls[0]).toMatchObject({
      id: "call_1",
      name: "write",
      arguments: {
        path: "C:\\Users\\DELL\\Desktop\\بيثون كرافت\\main.py",
        content: "for number in range(1, 11):\n    print(number)",
      },
    })

    const multi = [
      "<||DSML|| calls>",
      '<||DSML|| invoke name="read">',
      '<||DSML|| parameter name="filePath" string="true">notes.txt</||DSML|| parameter>',
      '<||DSML|| parameter name="options" string="false">{"limit":5,"tags":["a","b"]}</||DSML|| parameter>',
      "</||DSML|| invoke>",
      '<||DSML|| invoke name="beta_tool">',
      '<||DSML|| parameter name="flag" string="false">true</||DSML|| parameter>',
      "</||DSML|| invoke>",
      "</||DSML|| calls>",
    ].join("\n")
    const multiParsed = parseToolCalls(multi)
    expect(multiParsed.errors).toEqual([])
    expect(multiParsed.calls.map((call) => call.name)).toEqual(["read", "beta_tool"])
    expect(multiParsed.calls[0]!.arguments).toEqual({ filePath: "notes.txt", options: { limit: 5, tags: ["a", "b"] } })
    expect(multiParsed.calls[1]!.arguments).toEqual({ flag: true })

    const json = '<tool_call>{"name":"read","arguments":{"filePath":"a.py"}}</tool_call>'
    expect(parseToolCalls(json).calls[0]).toMatchObject({ name: "read", arguments: { filePath: "a.py" } })

    const prefix = "I will read it now.\n<||DSML|| calls>"
    expect(partialToolSyntaxLength(prefix.slice(0, prefix.indexOf("<") + 5))).toBe(5)
    expect(partialToolSyntaxLength(prefix)).toBe("<||DSML|| calls>".length)
    expect(partialToolSyntaxLength("ordinary text < 3")).toBe(0)
  })

  test("normalizes the Shumei device id and falls back to the thumbcache cookie", () => {
    expect(normalizeShumeiDeviceId(SHUMEI_RAW)).toBe(SHUMEI_ID)
    expect(normalizeShumeiDeviceId(SHUMEI_ID)).toBe(SHUMEI_ID)
    expect(normalizeShumeiDeviceId(`"${SHUMEI_ID}"`)).toBe(SHUMEI_ID)
    expect(normalizeShumeiDeviceId(SHUMEI_SMID_V2)).toBeNull()

    const cookies = `ds_session_id=abc; .thumbcache_6b2e5483f9d858d7c661c5e276b6a6ae=${encodeURIComponent(SHUMEI_RAW)}; smidV2=${SHUMEI_SMID_V2}`
    expect(extractShumeiDeviceIdFromCookies(cookies)).toBe(SHUMEI_ID)
    const client = new DeepSeekClient({ token: "test-token", shumeiDeviceId: SHUMEI_SMID_V2, cookies })
    expect(client.shumeiDeviceId).toBe(SHUMEI_ID)

    const fromCookieHeader = sessionFromBrowserState({
      href: "https://chat.deepseek.com/",
      userAgent: "Chrome/159",
      language: "en-US",
      localStorage: { userToken: JSON.stringify({ value: "test-token" }) },
      cookie: `.thumbcache_6b2e5483f9d858d7c661c5e276b6a6ae=${encodeURIComponent(SHUMEI_RAW)}`,
      shumeiDeviceId: null,
    })
    expect(fromCookieHeader.shumeiDeviceId).toBe(SHUMEI_ID)
    expect(fromCookieHeader.locale).toBe("en_US")

    const fromBrowserCookies = sessionFromBrowserState(
      {
        href: "https://chat.deepseek.com/",
        language: "en-US",
        localStorage: { userToken: JSON.stringify({ value: "test-token" }) },
        shumeiDeviceId: SHUMEI_SMID_V2,
        cookie: "ds_session_id=old",
      },
      [{ name: ".thumbcache_6b2e5483f9d858d7c661c5e276b6a6ae", value: SHUMEI_RAW, domain: "chat.deepseek.com" }],
    )
    expect(fromBrowserCookies.shumeiDeviceId).toBe(SHUMEI_ID)
  })

  it.effect("streams DSML as a tool call without leaking markup into visible text", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_dsml_stream"
      const full = [
        "I will read the file now.",
        "<||DSML|| calls>",
        '<||DSML|| invoke name="read">',
        '<||DSML|| parameter name="filePath" string="true">notes.txt</||DSML|| parameter>',
        "</||DSML|| invoke>",
        "</||DSML|| calls>",
      ].join("\n")
      DeepSeekClient.prototype.chatCompletion = async function (sessionId, prompt, options = {}) {
        sent.push({ sessionId, prompt, options })
        const first = full.slice(0, full.indexOf("<") + 5)
        options.onEvent?.({
          type: "delta",
          contentDelta: first,
          content: first,
          thinking: "",
          thinkingDelta: "",
          response: {} as any,
          raw: {},
        })
        options.onEvent?.({
          type: "delta",
          contentDelta: full.slice(first.length),
          content: full,
          thinking: "",
          thinkingDelta: "",
          response: {} as any,
          raw: {},
        })
        return completion(sessionId, nextMessage++, full)
      }

      const response = yield* run({
        sessionID,
        system: ["Base"],
        messages: [Message.user("Read notes.txt")],
        tools: [readTool],
      })

      expect(sent).toHaveLength(1)
      expect(sent[0]!.options.thinking).toBe(false)
      expect(sent[0]!.options.search).toBe(true)
      expect(response.text.trim()).toBe("I will read the file now.")
      expect(response.text).not.toContain("DSML")
      expect(response.toolCalls).toHaveLength(1)
      expect(response.toolCalls[0]).toMatchObject({ name: "read", input: { filePath: "notes.txt" } })
      expect(response.finishReason.normalized).toBe("tool-calls")
    }),
  )

  it.effect("retries with thinking disabled when deep thinking fails with generation_err on a tool call", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_generation_fallback"
      const writeTool = tool("write", "Write a file")
      const dsml = [
        "<||DSML|| calls>",
        '<||DSML|| invoke name="write">',
        '<||DSML|| parameter name="path" string="true">notes.txt</||DSML|| parameter>',
        '<||DSML|| parameter name="content" string="true">hello</||DSML|| parameter>',
        "</||DSML|| invoke>",
        "</||DSML|| calls>",
      ].join("\n")

      DeepSeekClient.prototype.chatCompletion = async function (sessionId, prompt, options = {}) {
        sent.push({ sessionId, prompt, options })
        const hint = {
          type: "error",
          content: "Server is temporarily unavailable.",
          finishReason: "generation_err",
        }
        options.onEvent?.({ type: "hint", data: hint })
        const failed = completion(sessionId, 1001, "")
        const error = new DeepSeekApiError("Server is temporarily unavailable.", { details: { hint, result: failed } })
        ;(error as any).result = failed
        throw error
      }
      regenerateImpl = async (sessionId, _childMessageId, options) => {
        options.onEvent?.({
          type: "delta",
          contentDelta: dsml,
          content: dsml,
          thinking: "",
          thinkingDelta: "",
          response: {} as any,
          raw: {},
        })
        return completion(sessionId, 1002, dsml)
      }

      const response = yield* run({
        sessionID,
        selectedModel: thinkingModel,
        system: ["Base"],
        messages: [Message.user("Write notes.txt")],
        tools: [writeTool],
      })

      expect(sent).toHaveLength(1)
      expect(sent[0]!.sessionId).toBe("remote-1")
      expect(sent[0]!.options.thinking).toBe(true)
      expect(regenerated).toHaveLength(1)
      expect(regenerated[0]!.sessionId).toBe("remote-1")
      expect(regenerated[0]!.childMessageId).toBe(1001)
      expect(regenerated[0]!.options).toMatchObject({ thinking: false, search: true, modelType: "default" })
      expect(response.text).toBe("")
      expect(response.toolCalls).toHaveLength(1)
      expect(response.toolCalls[0]).toMatchObject({ name: "write", input: { path: "notes.txt", content: "hello" } })
      expect(response.finishReason.normalized).toBe("tool-calls")
      expect(DeepSeekAccount.getDeepSeekAccountMapping(sessionID)).toMatchObject({
        remoteSessionId: "remote-1",
        parentMessageId: 1002,
        sentUpTo: 1,
        initialized: true,
      })
    }),
  )
})

describe("DeepSeek Account session rotation, mute handling, and throttling", () => {
  test("extracts rotated tokens and parses DeepSeek mute payload shapes", () => {
    expect(extractRotateToken(" new-token ")).toBe("new-token")
    expect(extractRotateToken({ token: "obj-token" })).toBe("obj-token")
    expect(extractRotateToken({ token: "obj-token", expire_at: 123 })).toBe("obj-token")
    expect(extractRotateToken(null)).toBeNull()
    expect(extractRotateToken("")).toBeNull()
    expect(extractRotateToken({ token: "" })).toBeNull()

    const untilSec = 1797921186
    const untilMs = untilSec * 1000
    expect(normalizeMuteUntilMs(untilSec)).toBe(untilMs)
    expect(normalizeMuteUntilMs(untilMs)).toBe(untilMs)
    expect(normalizeMuteUntilMs("1797921186")).toBe(untilMs)
    expect(normalizeMuteUntilMs(null)).toBeUndefined()
    expect(normalizeMuteUntilMs(0)).toBeUndefined()

    expect(parseMuteState({ mute: null })).toEqual({ isMuted: false })
    expect(parseMuteState({ mute: { mute_until: untilSec, msg: "Muted for abuse" }, quotas: [] })).toEqual({
      isMuted: true,
      muteUntil: untilMs,
      message: "Muted for abuse",
    })
    expect(parseMuteState({ chat: { is_muted: 1, mute_until: untilSec, msg: "legacy" } })).toEqual({
      isMuted: true,
      muteUntil: untilMs,
      message: "legacy",
    })
    expect(parseMuteState({ mute_until: untilSec, msg: "from error" }, { assumeMuted: true })).toEqual({
      isMuted: true,
      muteUntil: untilMs,
      message: "from error",
    })
    expect(isMuteText("You are muted until tomorrow")).toBe(true)
    expect(isMuteText("USER_IS_MUTED")).toBe(true)
    expect(isMuteText("normal error")).toBe(false)

    // Completion non-stream error: `{ code: 5, data: { mute_until, msg } }`.
    try {
      throwIfEnvelopeError({ code: 5, msg: "muted", data: { mute_until: untilSec, msg: "Muted" } as any }, 200)
      throw new Error("expected a mute error")
    } catch (error) {
      expect(error).toBeInstanceOf(DeepSeekMutedError)
      expect((error as DeepSeekMutedError).muteUntil).toBe(untilMs)
      expect((error as DeepSeekMutedError).restriction).toBe("muted")
    }

    // Global 50006 MUTE with the mute window inside `biz_data`.
    try {
      throwIfEnvelopeError(
        { code: 0, msg: "", data: { biz_code: 50006, biz_msg: "USER_IS_MUTED", biz_data: { mute_until: untilSec } } },
        200,
      )
      throw new Error("expected a mute error")
    } catch (error) {
      expect(error).toBeInstanceOf(DeepSeekMutedError)
      expect((error as DeepSeekMutedError).muteUntil).toBe(untilMs)
    }

    // Signed out keeps its own typed error so the provider can try token rotation.
    try {
      throwIfEnvelopeError(
        { code: 0, msg: "", data: { biz_code: 40003, biz_msg: "You have signed out of your account, please log in again." } },
        200,
      )
      throw new Error("expected an auth error")
    } catch (error) {
      expect(error).toBeInstanceOf(DeepSeekAuthError)
    }
  })

  it.effect("uses and reports a token rotated by the proactive device check", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_proactive_rotate"
      const originalToken = "proactive-original-token"
      const rotatedToken = "proactive-rotated-token"
      const selectedModel = accountModel({ token: originalToken, deviceId: "proactive-toggle-device" })
      const events = collectEvents()
      let seenToken: string | undefined
      DeepSeekClient.prototype.chatCompletion = async function (sessionId, prompt, options = {}) {
        seenToken = this.token
        sent.push({ sessionId, prompt, options })
        return completion(sessionId, nextMessage++, "Reply with rotated token")
      }
      checkDeviceImpl = async function () {
        expect(this.token).toBe(originalToken)
        this.token = rotatedToken
        this.onSessionUpdate?.({ token: rotatedToken })
        return { rotated: true, token: rotatedToken }
      }

      const response = yield* run({
        sessionID,
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Hello")],
      })

      expect(response.text).toBe("Reply with rotated token")
      expect(seenToken).toBe(rotatedToken)
      expect(deviceChecks).toBe(1)
      const rotation = events.events.find(
        (event) => event.type === "session-update" && event.sessionID === sessionID && event.token === rotatedToken,
      )
      expect(rotation).toBeDefined()
      events.unsubscribe()
    }),
  )

  it.effect("rotates a signed-out token through check_device once and retries before any frame is streamed", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_rotate_retry"
      const originalToken = "retry-original-token"
      const rotatedToken = "retry-rotated-token"
      const selectedModel = accountModel({ token: originalToken, deviceId: "retry-toggle-device" })
      const events = collectEvents()
      let calls = 0
      DeepSeekClient.prototype.chatCompletion = async function (sessionId, prompt, options = {}) {
        calls += 1
        sent.push({ sessionId, prompt, options })
        if (calls === 1) {
          expect(this.token).toBe(originalToken)
          throw new DeepSeekAuthError("You have signed out of your account, please log in again.", { code: 40003 })
        }
        expect(this.token).toBe(rotatedToken)
        return completion(sessionId, nextMessage++, "Reply after rotation")
      }
      checkDeviceImpl = async function () {
        // First (proactive) check: token still valid, no rotation. Forced check after 40003: rotation.
        if (deviceChecks === 1) return { rotated: false, token: this.token }
        this.token = rotatedToken
        this.onSessionUpdate?.({ token: rotatedToken })
        return { rotated: true, token: rotatedToken }
      }

      const response = yield* run({
        sessionID,
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Hello")],
      })

      expect(response.text).toBe("Reply after rotation")
      expect(calls).toBe(2)
      expect(deviceChecks).toBe(2)
      expect(sent).toHaveLength(2)
      expect(sent[1]!.sessionId).toBe(sent[0]!.sessionId)
      const sessionEvents = events.events.filter((event) => event.type !== "mapping" && event.sessionID === sessionID)
      expect(
        sessionEvents.some((event) => event.type === "session-update" && event.token === rotatedToken),
      ).toBe(true)
      expect(sessionEvents.some((event) => event.type === "login-required")).toBe(false)
      events.unsubscribe()
    }),
  )

  it.effect("reports login required without looping when check_device cannot rotate the token", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_rotate_failed"
      const selectedModel = accountModel({ token: "rotate-fail-original", deviceId: "rotate-fail-device" })
      const events = collectEvents()
      let calls = 0
      DeepSeekClient.prototype.chatCompletion = async function () {
        calls += 1
        throw new DeepSeekAuthError("You have signed out of your account, please log in again.", { code: 40003 })
      }

      const error = yield* run({
        sessionID,
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Hello")],
      }).pipe(Effect.flip)

      expect(error.reason._tag).toBe("Authentication")
      expect(error.message).toContain(DeepSeekAccount.LOGIN_REQUIRED_MARKER)
      expect(calls).toBe(1)
      expect(deviceChecks).toBe(2)
      const loginEvents = events.events.filter(
        (event) => event.type === "login-required" && event.sessionID === sessionID,
      )
      expect(loginEvents).toHaveLength(1)
      events.unsubscribe()
    }),
  )

  it.effect("checks the device once per token per process instead of on every request", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_device_throttle"
      const selectedModel = accountModel({ token: "device-throttle-token", deviceId: "device-throttle-device" })
      yield* run({ sessionID, selectedModel, system: ["Base"], messages: [Message.user("One")] })
      yield* run({
        sessionID,
        selectedModel,
        system: ["Base"],
        messages: [Message.user("One"), Message.assistant("Reply 1"), Message.user("Two")],
      })

      expect(sent).toHaveLength(2)
      expect(deviceChecks).toBe(1)
    }),
  )

  it.effect("answers title requests without creating a remote chat or completion", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_title_noop"
      const selectedModel = accountModel({ token: "title-noop-token", deviceId: "title-noop-device" })
      const response = yield* run({
        sessionID,
        kind: "title",
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Name this conversation")],
      })

      expect(response.text).toBe("")
      expect(created).toEqual([])
      expect(sent).toEqual([])
      expect(deviceChecks).toBe(0)
    }),
  )

  it.effect("fails fast on a persisted mute window and clears it once elapsed", () =>
    Effect.gen(function* () {
      const events = collectEvents()
      const future = Date.now() + 60 * 60 * 1000
      const mutedModel = accountModel({
        token: "muted-short-circuit-token",
        deviceId: "muted-short-circuit-device",
        muteUntil: future,
      })
      const error = yield* run({
        sessionID: "ses_deepseek_muted_short_circuit",
        selectedModel: mutedModel,
        system: ["Base"],
        messages: [Message.user("Hello")],
      }).pipe(Effect.flip)

      expect(error.reason._tag).toBe("InvalidRequest")
      expect(error.message).toContain(DeepSeekAccount.MUTED_MARKER)
      expect(error.message).toContain("until")
      expect(created).toEqual([])
      expect(sent).toEqual([])
      expect(deviceChecks).toBe(0)
      expect(
        events.events.some(
          (event) =>
            event.type === "muted" &&
            event.sessionID === "ses_deepseek_muted_short_circuit" &&
            event.muteUntil === future,
        ),
      ).toBe(true)

      const expiredModel = accountModel({
        token: "muted-expired-token",
        deviceId: "muted-expired-device",
        muteUntil: Date.now() - 1000,
      })
      const response = yield* run({
        sessionID: "ses_deepseek_mute_expired",
        selectedModel: expiredModel,
        system: ["Base"],
        messages: [Message.user("Hello")],
      })
      expect(response.text).toContain("Reply")
      expect(
        events.events.some(
          (event) =>
            event.type === "session-update" &&
            event.sessionID === "ses_deepseek_mute_expired" &&
            event.muteUntil === null,
        ),
      ).toBe(true)
      events.unsubscribe()
    }),
  )

  it.effect("maps a completion mute error to a non-retryable failure and persists the mute window", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_mute_envelope"
      const untilSec = Math.floor(Date.now() / 1000) + 3 * 24 * 3600
      const untilMs = untilSec * 1000
      const selectedModel = accountModel({ token: "mute-envelope-token", deviceId: "mute-envelope-device" })
      const events = collectEvents()
      DeepSeekClient.prototype.chatCompletion = async function () {
        throw new DeepSeekMutedError("DeepSeek temporarily muted this account.", {
          code: 5,
          restriction: "muted",
          muteUntil: untilMs,
          muteMessage: "Temporarily muted",
        })
      }

      const error = yield* run({
        sessionID,
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Hello")],
      }).pipe(Effect.flip)

      expect(error.reason._tag).toBe("InvalidRequest")
      expect(error.message).toContain(DeepSeekAccount.MUTED_MARKER)
      expect(error.message).toContain("waiting lifts it automatically")
      expect(statusChecks).toBe(0)
      expect(
        events.events.some(
          (event) => event.type === "session-update" && event.sessionID === sessionID && event.muteUntil === untilMs,
        ),
      ).toBe(true)
      expect(
        events.events.some(
          (event) => event.type === "muted" && event.sessionID === sessionID && event.muteUntil === untilMs,
        ),
      ).toBe(true)
      events.unsubscribe()
    }),
  )

  it.effect("probes chat/status once on the ambiguous unavailable hint and reports the mute window", () =>
    Effect.gen(function* () {
      const events = collectEvents()
      const untilSec = Math.floor(Date.now() / 1000) + 2 * 24 * 3600
      const untilMs = untilSec * 1000
      const selectedModel = accountModel({ token: "mute-probe-token", deviceId: "mute-probe-device" })
      DeepSeekClient.prototype.chatCompletion = async function () {
        const hint = { type: "error", content: "Server is temporarily unavailable.", finishReason: "generation_err" }
        throw new DeepSeekApiError(hint.content, { details: { hint } })
      }
      statusImpl = async () => ({
        generated_at: Date.now() / 1000,
        mute: { mute_until: untilSec, msg: "Temporarily muted" },
        quotas: [],
      })

      const error = yield* run({
        sessionID: "ses_deepseek_mute_probe",
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Hello")],
      }).pipe(Effect.flip)

      expect(error.reason._tag).toBe("InvalidRequest")
      expect(error.message).toContain(DeepSeekAccount.MUTED_MARKER)
      expect(statusChecks).toBe(1)
      expect(
        events.events.some(
          (event) =>
            event.type === "muted" && event.sessionID === "ses_deepseek_mute_probe" && event.muteUntil === untilMs,
        ),
      ).toBe(true)
      expect(
        events.events.some(
          (event) =>
            event.type === "session-update" &&
            event.sessionID === "ses_deepseek_mute_probe" &&
            event.muteUntil === untilMs,
        ),
      ).toBe(true)

      // A second ambiguous failure in the same token window stays throttled: no extra status call.
      const second = yield* run({
        sessionID: "ses_deepseek_mute_probe_2",
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Hello again")],
      }).pipe(Effect.flip)
      expect(second.message).toContain("Server is temporarily unavailable.")
      expect(second.message).not.toContain(DeepSeekAccount.MUTED_MARKER)
      expect(statusChecks).toBe(1)
      events.unsubscribe()
    }),
  )
})

describe("DeepSeek Account diagnostics and regenerate auth recovery", () => {
  type DiagnosticEvent = Extract<DeepSeekAccount.DeepSeekAccountEvent, { type: "diagnostic" }>
  const diagnosticsOf = (events: DeepSeekAccount.DeepSeekAccountEvent[]) =>
    events.filter((event): event is DiagnosticEvent => event.type === "diagnostic")
  const generationError = (sessionId: string) => {
    const hint = { type: "error", content: "Server is temporarily unavailable.", finishReason: "generation_err" }
    const failed = completion(sessionId, 1001, "")
    const error = new DeepSeekApiError(hint.content, { details: { hint, result: failed } })
    ;(error as any).result = failed
    return error
  }

  it.effect("logs the primary generation_err before the tool fallback without leaking tokens", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_fallback_diagnostics"
      const writeTool = tool("write", "Write a file")
      const rawToken = "primary-secret-token-0123456789abcdef"
      const rotatedToken = "rotated-secret-token-0123456789abcdef"
      const selectedModel = accountModel({ token: rawToken, deviceId: "fallback-diag-device", thinking: true })
      const events = collectEvents()
      DeepSeekClient.prototype.chatCompletion = async function (sessionId) {
        sent.push({ sessionId, prompt: "", options: {} })
        throw generationError(sessionId)
      }
      regenerateImpl = async (sessionId) => completion(sessionId, nextMessage++, "Recovered answer")

      const response = yield* run({
        sessionID,
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Write notes.txt")],
        tools: [writeTool],
      })

      expect(response.text).toBe("Recovered answer")
      expect(regenerated).toHaveLength(1)
      const diagnostics = diagnosticsOf(events.events)
      const order = diagnostics.map((event) => event.event)
      expect(order.indexOf("completion failed")).toBeGreaterThanOrEqual(0)
      expect(order.indexOf("completion failed")).toBeLessThan(order.indexOf("tool fallback start"))
      expect(order.indexOf("tool fallback start")).toBeLessThan(order.indexOf("tool fallback completed"))

      const failed = diagnostics.find((event) => event.event === "completion failed")
      expect(failed?.level).toBe("warn")
      expect(failed?.fields).toMatchObject({
        hintFinishReason: "generation_err",
        hintContent: "Server is temporarily unavailable.",
        responseMessageId: 1001,
      })
      const fallback = diagnostics.find((event) => event.event === "tool fallback start")
      expect(fallback?.fields).toMatchObject({
        childMessageId: 1001,
        thinking: false,
        primaryHintFinishReason: "generation_err",
        primaryHintContent: "Server is temporarily unavailable.",
      })
      const serialized = JSON.stringify(diagnostics)
      expect(serialized).not.toContain(rawToken)
      expect(serialized).not.toContain(rotatedToken)
      events.unsubscribe()
    }),
  )

  it.effect("rotates through check_device once and retries regenerate after a 40003 mid-turn", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_regenerate_rotate"
      const writeTool = tool("write", "Write a file")
      const originalToken = "regen-rotate-original-token"
      const rotatedToken = "regen-rotate-replacement-token"
      const selectedModel = accountModel({ token: originalToken, deviceId: "regen-rotate-device", thinking: true })
      const events = collectEvents()
      let regenerateCalls = 0
      DeepSeekClient.prototype.chatCompletion = async function (sessionId, _prompt, options = {}) {
        sent.push({ sessionId, prompt: "", options })
        options.onEvent?.({
          type: "delta",
          contentDelta: "reasoning so far",
          content: "",
          thinking: "reasoning so far",
          thinkingDelta: "reasoning so far",
          response: {} as any,
          raw: {},
        })
        throw generationError(sessionId)
      }
      DeepSeekClient.prototype.regenerate = async function (sessionId, childMessageId, options = {}) {
        regenerateCalls += 1
        regenerated.push({ sessionId, childMessageId, options })
        if (regenerateCalls === 1) {
          throw new DeepSeekAuthError("You have signed out of your account, please log in again.", {
            status: 200,
            code: 40003,
            bizCode: 40003,
          })
        }
        expect(this.token).toBe(rotatedToken)
        options.onEvent?.({
          type: "delta",
          contentDelta: "Recovered after rotation",
          content: "Recovered after rotation",
          thinking: "",
          thinkingDelta: "",
          response: {} as any,
          raw: {},
        })
        return completion(sessionId, 1002, "Recovered after rotation")
      }
      checkDeviceImpl = async function () {
        if (deviceChecks === 1) return { rotated: false, token: this.token }
        this.token = rotatedToken
        this.onSessionUpdate?.({ token: rotatedToken })
        return { rotated: true, token: rotatedToken, rotatePresent: true, status: 200, code: 0, bizCode: 0 }
      }

      const response = yield* run({
        sessionID,
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Write notes.txt")],
        tools: [writeTool],
      })

      expect(response.text).toBe("Recovered after rotation")
      expect(regenerateCalls).toBe(2)
      expect(deviceChecks).toBe(2)
      const sessionEvents = events.events.filter((event) => event.type !== "mapping" && event.sessionID === sessionID)
      expect(sessionEvents.some((event) => event.type === "session-update" && event.token === rotatedToken)).toBe(true)
      expect(sessionEvents.some((event) => event.type === "login-required")).toBe(false)

      const diagnostics = diagnosticsOf(events.events)
      const forcedCheck = diagnostics.find(
        (event) => event.event === "device check completed" && event.fields?.phase === "forced",
      )
      expect(forcedCheck?.fields).toMatchObject({ rotated: true, rotatePresent: true })
      const failedFallback = diagnostics.find((event) => event.event === "tool fallback failed")
      expect(failedFallback?.fields).toMatchObject({ attempt: 1, code: 40003, retryFrames: 0 })
      expect(diagnostics.some((event) => event.event === "tool fallback retry")).toBe(true)
      const completedFallback = diagnostics.find((event) => event.event === "tool fallback completed")
      expect(completedFallback?.fields).toMatchObject({ attempt: 2 })
      expect(JSON.stringify(diagnostics)).not.toContain(originalToken)
      expect(JSON.stringify(diagnostics)).not.toContain(rotatedToken)
      events.unsubscribe()
    }),
  )

  it.effect("reports login required once when regenerate 40003 cannot be rotated", () =>
    Effect.gen(function* () {
      const sessionID = "ses_deepseek_regenerate_revoked"
      const writeTool = tool("write", "Write a file")
      const selectedModel = accountModel({
        token: "regen-revoked-original-token",
        deviceId: "regen-revoked-device",
        thinking: true,
      })
      const events = collectEvents()
      let regenerateCalls = 0
      DeepSeekClient.prototype.chatCompletion = async function (sessionId, _prompt, options = {}) {
        sent.push({ sessionId, prompt: "", options })
        options.onEvent?.({
          type: "delta",
          contentDelta: "reasoning so far",
          content: "",
          thinking: "reasoning so far",
          thinkingDelta: "reasoning so far",
          response: {} as any,
          raw: {},
        })
        throw generationError(sessionId)
      }
      regenerateImpl = async () => {
        regenerateCalls += 1
        throw new DeepSeekAuthError("You have signed out of your account, please log in again.", {
          status: 200,
          code: 40003,
          bizCode: 40003,
        })
      }
      checkDeviceImpl = async function () {
        if (deviceChecks === 1) return { rotated: false, token: this.token }
        throw new DeepSeekAuthError("Authorization Failed", { status: 200, code: 40003, bizCode: 40003 })
      }

      const error = yield* run({
        sessionID,
        selectedModel,
        system: ["Base"],
        messages: [Message.user("Write notes.txt")],
        tools: [writeTool],
      }).pipe(Effect.flip)

      expect(error.reason._tag).toBe("Authentication")
      expect(error.message).toContain(DeepSeekAccount.LOGIN_REQUIRED_MARKER)
      expect(regenerateCalls).toBe(1)
      expect(deviceChecks).toBe(2)
      const loginEvents = events.events.filter(
        (event) => event.type === "login-required" && event.sessionID === sessionID,
      )
      expect(loginEvents).toHaveLength(1)

      const diagnostics = diagnosticsOf(events.events)
      const failedCheck = diagnostics.find((event) => event.event === "device check failed")
      expect(failedCheck?.fields).toMatchObject({ phase: "forced", code: 40003 })
      expect(diagnostics.some((event) => event.event === "tool fallback failed")).toBe(true)
      expect(diagnostics.some((event) => event.event === "auth failed after stream started")).toBe(true)
      expect(diagnostics.some((event) => event.event === "tool fallback retry")).toBe(false)
      events.unsubscribe()
    }),
  )
})
