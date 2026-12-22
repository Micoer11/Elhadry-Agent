import type { IntegrationOAuthMethodRegistration } from "@elhadry/plugin/effect/integration"
import { define } from "@elhadry/plugin/effect/plugin"
import { SessionEvent } from "@elhadry/schema/session-event"
import { Effect, Queue, Schema, Stream } from "effect"
import {
  DeepSeekClient,
  browserLogin,
  clearDeepSeekAccountMapping,
  DEFAULT_BASE_URL,
  extractShumeiDeviceIdFromCookies,
  getDeepSeekAccountMapping,
  isMuteStateActive,
  LOGIN_REQUIRED_MARKER,
  mapDeepSeekError,
  normalizeShumeiDeviceId,
  onDeepSeekAccountEvent,
  parseMuteState,
  setDeepSeekAccountMapping,
  type DeepSeekAccountEvent,
  type DeepSeekAccountMapping,
} from "@elhadry/ai/providers/deepseek-account"
import type { ConnectionInfo } from "@elhadry/client"
import { Bus } from "../../bus.js"
import { Credential } from "../../credential.js"
import { Integration } from "../../integration.js"
import { IntegrationConnection } from "../../integration/connection.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { Session } from "../../session.js"
import type { PluginInternal } from "../internal.js"

const providerID = Provider.ID.make("deepseek-account")
const integrationID = Integration.ID.make("deepseek-account")
const methodID = Integration.MethodID.make("login-window")
const packageName = "@elhadry/ai/providers/deepseek-account"
const modelID = Model.ID.make("deepseek-flash")
const mappingPrefix = "mapping:"
const credentialLifetime = 30 * 24 * 60 * 60 * 1000

const metadataKeys = [
  "deviceId",
  "did",
  "settingsJwt",
  "cookies",
  "locale",
  "clientVersion",
  "userAgent",
] as const

function mappingKey(sessionID: string) {
  return `${mappingPrefix}${sessionID}`
}

function credentialMetadata(value: Credential.OAuth) {
  const metadata = value.metadata ?? {}
  const cookies = typeof metadata.cookies === "string" ? metadata.cookies : undefined
  return {
    baseUrl: typeof metadata.baseUrl === "string" ? metadata.baseUrl : DEFAULT_BASE_URL,
    deviceId: typeof metadata.deviceId === "string" ? metadata.deviceId : undefined,
    did: typeof metadata.did === "string" ? metadata.did : undefined,
    shumeiDeviceId:
      normalizeShumeiDeviceId(metadata.shumeiDeviceId) ?? extractShumeiDeviceIdFromCookies(cookies) ?? null,
    settingsJwt: typeof metadata.settingsJwt === "string" ? metadata.settingsJwt : undefined,
    cookies,
    locale: typeof metadata.locale === "string" ? metadata.locale : undefined,
    clientVersion: typeof metadata.clientVersion === "string" ? metadata.clientVersion : undefined,
    timezoneOffsetSeconds: typeof metadata.timezoneOffsetSeconds === "number" ? metadata.timezoneOffsetSeconds : undefined,
    userAgent: typeof metadata.userAgent === "string" ? metadata.userAgent : undefined,
  }
}

function clientFromCredential(value: Credential.OAuth) {
  const metadata = credentialMetadata(value)
  return new DeepSeekClient({
    token: value.access,
    baseUrl: metadata.baseUrl,
    deviceId: metadata.deviceId,
    did: metadata.did,
    shumeiDeviceId: metadata.shumeiDeviceId,
    settingsJwt: metadata.settingsJwt,
    cookies: metadata.cookies,
    locale: metadata.locale,
    clientVersion: metadata.clientVersion,
    timezoneOffsetSeconds: metadata.timezoneOffsetSeconds,
    userAgent: metadata.userAgent,
  })
}

function credentialLabel(value: Credential.OAuth) {
  const metadata = value.metadata ?? {}
  for (const key of ["email", "name", "phone", "userId"]) {
    const candidate = metadata[key]
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  return undefined
}

function settingsFromCredential(value: Credential.Value): Provider.Settings {
  if (value.type !== "oauth" || value.methodID !== methodID) return {}
  const metadata = value.metadata ?? {}
  const result: Record<string, unknown> = {}
  for (const key of metadataKeys) {
    const candidate = metadata[key]
    if (typeof candidate === "string" && candidate !== "") result[key] = candidate
  }
  if (typeof metadata.timezoneOffsetSeconds === "number") {
    result.timezoneOffsetSeconds = metadata.timezoneOffsetSeconds
  }
  if (typeof metadata.muteUntil === "number" && Number.isFinite(metadata.muteUntil) && metadata.muteUntil > 0) {
    result.muteUntil = metadata.muteUntil
  }
  const baseURL = typeof metadata.baseUrl === "string" ? metadata.baseUrl : undefined
  if (baseURL) result.baseURL = baseURL
  const shumeiDeviceId = credentialMetadata(value).shumeiDeviceId
  if (shumeiDeviceId) result.shumeiDeviceId = shumeiDeviceId
  return result as Provider.Settings
}

function encodeMapping(mapping: DeepSeekAccountMapping) {
  return JSON.parse(JSON.stringify(mapping)) as Schema.Json
}

function decodeMapping(value: Schema.Json): DeepSeekAccountMapping | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as unknown as DeepSeekAccountMapping
}

function deepseekModel(): Model.Info {
  const base = Model.Info.default(providerID, modelID)
  return {
    ...base,
    modelID,
    name: "DeepSeek Flash",
    package: packageName,
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: [{ id: Model.VariantID.make("thinking"), settings: { thinking: true } }],
    limit: { context: 900_000, output: 32_000 },
    cost: [],
    status: "active",
    enabled: true,
  }
}

const oauth = (): IntegrationOAuthMethodRegistration => ({
  integrationID,
  method: {
    id: methodID,
    type: "oauth",
    label: "Sign in with DeepSeek",
  },
  authorize: () =>
    Effect.gen(function* () {
      const loginUrl = `${DEFAULT_BASE_URL}/sign_in`
      return {
        mode: "auto" as const,
        url: loginUrl,
        instructions:
          "Complete sign-in in the DeepSeek browser window, including any verification challenge. The window closes automatically once the account is connected.",
        callback: Effect.gen(function* () {
          // One stable browser profile: cookies, device ids and shumei state stay the
          // same across logins, like the user's normal browser on chat.deepseek.com.
          const result = yield* Effect.tryPromise({
            try: (signal) =>
              browserLogin({
                baseUrl: DEFAULT_BASE_URL,
                loginUrl,
                signal,
              }),
            catch: (cause) => cause,
          })
          const session = result.session
          const user = result.user
          const userInfo = result.userInfo
          const email = user.email ?? userInfo.email ?? undefined
          const name = typeof userInfo.name === "string" ? userInfo.name : undefined
          const phone = user.mobile_number ?? userInfo.mobileNumber ?? undefined
          const mute = parseMuteState(user.chat)
          const activeMute = mute && isMuteStateActive(mute) ? mute : null
          const metadata: Record<string, unknown> = {
            baseUrl: session.baseUrl ?? DEFAULT_BASE_URL,
            ...(session.deviceId ? { deviceId: session.deviceId } : {}),
            ...(session.did ? { did: session.did } : {}),
            shumeiDeviceId: session.shumeiDeviceId ?? null,
            ...(session.settingsJwt ? { settingsJwt: session.settingsJwt } : {}),
            ...(session.cookies ? { cookies: session.cookies } : {}),
            ...(session.locale ? { locale: session.locale } : {}),
            ...(session.clientVersion ? { clientVersion: session.clientVersion } : {}),
            ...(typeof session.timezoneOffsetSeconds === "number"
              ? { timezoneOffsetSeconds: session.timezoneOffsetSeconds }
              : {}),
            ...(session.userAgent ? { userAgent: session.userAgent } : {}),
            ...(activeMute && typeof activeMute.muteUntil === "number" ? { muteUntil: activeMute.muteUntil } : {}),
            ...(email ? { email } : {}),
            ...(typeof name === "string" && name ? { name } : {}),
            ...(phone ? { phone } : {}),
            ...(user.id ? { userId: user.id } : {}),
            userInfo,
          }
          if (activeMute) {
            yield* Effect.logWarning("DeepSeek Account is temporarily muted after sign-in", {
              muteUntil:
                typeof activeMute.muteUntil === "number" ? new Date(activeMute.muteUntil).toISOString() : undefined,
            })
          }
          return Credential.OAuth.make({
            type: "oauth",
            methodID,
            access: session.token,
            refresh: session.token || "",
            expires: Date.now() + credentialLifetime,
            metadata,
          })
        }),
      }
    }),
  refresh: (value) =>
    Effect.gen(function* () {
      const client = clientFromCredential(value)
      let settingsJwt: string | undefined
      client.onSessionUpdate = (patch) => {
        if (patch.settingsJwt) settingsJwt = patch.settingsJwt
      }
      // Pick up a server-rotated web token before validating the session.
      yield* Effect.tryPromise({
        try: (signal) => client.checkDevice({ signal }),
        catch: (cause) => cause,
      }).pipe(Effect.ignore)
      const user = yield* Effect.tryPromise({
        try: (signal) => client.getCurrentUser(signal),
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((cause) => {
          const mapped = mapDeepSeekError(cause)
          if (mapped.reason.message.includes(LOGIN_REQUIRED_MARKER)) {
            return Effect.fail(new Error(mapped.reason.message))
          }
          return Effect.succeed(undefined)
        }),
      )
      const metadata: Record<string, unknown> = { ...value.metadata }
      if (settingsJwt) metadata.settingsJwt = settingsJwt
      const mute = user ? parseMuteState(user.chat) : null
      if (mute) {
        if (isMuteStateActive(mute)) {
          if (typeof mute.muteUntil === "number") metadata.muteUntil = mute.muteUntil
        } else {
          delete metadata.muteUntil
        }
      }
      return Credential.OAuth.make({
        ...value,
        access: client.token || value.access,
        refresh: client.token || value.refresh,
        expires: Date.now() + credentialLifetime,
        metadata,
      })
    }),
  label: (credential) => credentialLabel(credential),
})

export const DeepSeekAccountPlugin = define({
  id: "opencode.provider.deepseek-account",
  effect: Effect.fn(function* (ctx) {
    const bus = yield* Bus.Service
    const credentials = yield* Credential.Service
    const queue = yield* Queue.unbounded<DeepSeekAccountEvent>()
    const current: { settings: Provider.Settings; source?: ConnectionInfo } = { settings: {} }

    const load = Effect.fn("DeepSeekAccountPlugin.load")(function* () {
      const connection = yield* ctx.integration.connection.active(integrationID)
      const stored =
        connection?.type === "credential"
          ? yield* credentials.get(Credential.ID.make(connection.id)).pipe(Effect.orElseSucceed(() => undefined))
          : undefined
      current.source = connection
      current.settings = stored ? settingsFromCredential(stored.value) : {}
    })

    yield* load()

    yield* ctx.integration.transform((editor) => {
      editor.update(integrationID, (integration) => {
        integration.name = "DeepSeek Account"
        integration.metadata = { ...integration.metadata, loginWindow: true }
      })
      editor.method.update(oauth())
    })

    yield* ctx.provider.transform((evt) => {
      evt.add({
        info: {
          id: providerID,
          integrationID,
          name: "DeepSeek Account",
          activation: "auto",
          package: packageName,
          ...(Object.keys(current.settings).length > 0 ? { settings: current.settings } : {}),
        },
        models: [deepseekModel()],
        ...(current.source ? { sourceConnection: current.source } : {}),
      })
    })

    yield* ctx.model.transform((models) => {
      const model = models.get(providerID, modelID)
      if (!model) return
      models.update(providerID, modelID, (draft) => {
        draft.name = "DeepSeek Flash"
        draft.capabilities = { tools: true, input: ["text", "image"], output: ["text"] }
        draft.limit = { context: 900_000, output: 32_000 }
        draft.variants = [{ id: Model.VariantID.make("thinking"), settings: { thinking: true } }]
        draft.cost = []
        draft.enabled = true
      })
    })

    yield* ctx.session.hook(
      "model.request",
      (evt) =>
        Effect.sync(() => {
          evt.headers["x-deepseek-kind"] = evt.kind
        }),
      { providerID },
    )

    yield* bus.subscribe([Credential.Event.Updated, Credential.Event.Switched]).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const previousSettings = JSON.stringify(current.settings)
          const previousSource = IntegrationConnection.key(current.source)
          yield* load()
          const changed =
            previousSettings !== JSON.stringify(current.settings) ||
            previousSource !== IntegrationConnection.key(current.source)
          if (!changed) return
          yield* ctx.provider.reload()
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    // Restore persisted remote-chat mappings before accepting new events.
    const hydrate = Effect.fn("DeepSeekAccountPlugin.hydrate")(function* () {
      let after: string | undefined
      while (true) {
        const page = yield* ctx.storage
          .scan({ prefix: mappingPrefix, ...(after === undefined ? {} : { after }), limit: 100 })
          .pipe(Effect.orElseSucceed(() => ({ entries: [], next: undefined })))
        for (const entry of page.entries) {
          const sessionID = entry.key.slice(mappingPrefix.length)
          if (!sessionID) continue
          const mapping = decodeMapping(entry.value)
          if (mapping) setDeepSeekAccountMapping(sessionID, mapping)
        }
        if (!page.next) break
        after = page.next
      }
    })
    yield* hydrate()

    const unsubscribe = onDeepSeekAccountEvent((event) => {
      Queue.offerUnsafe(queue, event)
    })
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))

    const handleEvent = Effect.fn("DeepSeekAccountPlugin.handleEvent")(function* (event: DeepSeekAccountEvent) {
      if (event.type === "mapping") {
        if (event.mapping === undefined) {
          yield* ctx.storage.remove(mappingKey(event.sessionID))
          return
        }
        yield* ctx.storage.set(mappingKey(event.sessionID), encodeMapping(event.mapping))
        return
      }
      if (event.type === "title") {
        const sessionID = Session.ID.make(event.sessionID)
        yield* ctx.session.update({ sessionID, title: event.title })
        return
      }
      if (event.type === "session-update") {
        const connection = yield* ctx.integration.connection.active(integrationID)
        if (connection?.type !== "credential") return
        const stored = yield* credentials.get(Credential.ID.make(connection.id))
        if (!stored || stored.value.type !== "oauth" || stored.value.methodID !== methodID) return
        const metadata: Record<string, unknown> = { ...stored.value.metadata }
        let metadataChanged = false
        if (event.settingsJwt && metadata.settingsJwt !== event.settingsJwt) {
          metadata.settingsJwt = event.settingsJwt
          metadataChanged = true
        }
        if (event.muteUntil === null) {
          if ("muteUntil" in metadata) {
            delete metadata.muteUntil
            metadataChanged = true
          }
        } else if (typeof event.muteUntil === "number" && metadata.muteUntil !== event.muteUntil) {
          metadata.muteUntil = event.muteUntil
          metadataChanged = true
        }
        const tokenChanged = Boolean(event.token && event.token !== stored.value.access)
        if (!metadataChanged && !tokenChanged) return
        yield* credentials.update(stored.id, {
          value: Credential.OAuth.make({
            ...stored.value,
            ...(tokenChanged ? { access: event.token!, refresh: event.token!, expires: Date.now() + credentialLifetime } : {}),
            metadata,
          }),
        })
        return
      }
      if (event.type === "diagnostic") {
        const fields = { ...(event.fields ?? {}) }
        if (event.level === "warn") {
          yield* Effect.logWarning(`DeepSeek Account ${event.event}`, fields)
        } else {
          yield* Effect.logInfo(`DeepSeek Account ${event.event}`, fields)
        }
        return
      }
      if (event.type === "captcha") {
        yield* Effect.logWarning("DeepSeek Account requires manual captcha verification", {
          sessionID: event.sessionID,
          message: event.message,
        })
        return
      }
      if (event.type === "muted") {
        yield* Effect.logWarning("DeepSeek Account is temporarily restricted", {
          sessionID: event.sessionID,
          muteUntil: typeof event.muteUntil === "number" ? new Date(event.muteUntil).toISOString() : undefined,
          message: event.message,
        })
        return
      }
      yield* Effect.logWarning("DeepSeek Account requires signing in again", {
        sessionID: event.sessionID,
        message: event.message,
      })
    })

    yield* Queue.take(queue).pipe(
      Effect.flatMap((event) =>
        handleEvent(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to handle DeepSeek Account event", { type: event.type, cause }),
          ),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    )

    // Deleting an app conversation also removes its remote DeepSeek chat.
    yield* bus
      .subscribe(SessionEvent.Deleted)
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const sessionID = event.data.sessionID
            const mapping = getDeepSeekAccountMapping(sessionID)
            if (!mapping) return
            clearDeepSeekAccountMapping(sessionID)
            yield* ctx.storage.remove(mappingKey(sessionID)).pipe(Effect.ignore)
            if (!mapping.remoteSessionId) return
            const connection = yield* ctx.integration.connection.active(integrationID)
            const stored =
              connection?.type === "credential"
                ? yield* credentials
                    .get(Credential.ID.make(connection.id))
                    .pipe(Effect.orElseSucceed(() => undefined))
                : undefined
            if (!stored || stored.value.type !== "oauth" || stored.value.methodID !== methodID) return
            const client = clientFromCredential(stored.value)
            const remoteSessionId = mapping.remoteSessionId
            yield* Effect.tryPromise({
              try: (signal) => client.deleteSession(remoteSessionId, signal),
              catch: (cause) => cause,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to delete remote DeepSeek chat", { sessionID, cause }),
              ),
            )
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to sync deleted DeepSeek conversation", { sessionID: event.data.sessionID, cause }),
            ),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
} satisfies PluginInternal.InternalPlugin)
