import { Model } from "@elhadry/core/model"
import { Provider } from "@elhadry/core/provider"
import { ProviderDiscovery } from "@elhadry/core/provider-discovery"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { awaitPlugins, response } from "../location"

export const ModelHandler = HttpApiBuilder.group(Api, "server.model", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "model.list",
        Effect.fn(function* (ctx) {
          yield* awaitPlugins
          yield* refreshDiscoveredModels()
          const models = yield* Model.Service
          return yield* response(models.available(ctx.query.types))
        }),
      )
      .handle(
        "model.default",
        Effect.fn(function* () {
          yield* awaitPlugins
          const models = yield* Model.Service
          return yield* response(models.default())
        }),
      )
  }),
)

// A model configured before its provider advertised reasoning levels reaches the window without them. The first
// model list request reads the provider's own `/models` response, then rebuilds the transforms that apply it.
const refreshDiscoveredModels = Effect.fnUntraced(function* () {
  const providers = yield* Provider.Service
  const models = yield* Model.Service
  const snapshot = yield* providers.snapshot()
  const targets = snapshot.available.flatMap((record) => {
    const baseURL = record.provider.settings?.baseURL
    if (typeof baseURL !== "string") return []
    const models = Array.from(record.models.values())
    // A provider without models can still advertise them; a provider that asks for always-fresh discovery should be
    // read on every model list request instead of waiting for the cache to expire.
    const force = record.provider.settings?.discovery === "always"
    if (!force && models.length > 0 && !models.some((model) => model.enabled && model.variants.length === 0))
      return []
    const apiKey = record.provider.settings?.apiKey
    return [
      {
        baseURL,
        force,
        ...(typeof apiKey === "string" && apiKey !== "public" ? { apiKey } : {}),
        ...(record.provider.headers ? { headers: record.provider.headers } : {}),
      },
    ]
  })
  // The same gateway can be configured under more than one provider id; one request serves them all.
  const unique = Array.from(
    new Map(targets.map((target) => [target.baseURL.trim().replace(/\/+$/, "").toLowerCase(), target])).values(),
  )
  const fetched = yield* Effect.forEach(
    unique.filter((target) => !target.force),
    (target) => ProviderDiscovery.refresh(target).pipe(Effect.catch(() => Effect.succeed(false))),
    { concurrency: "unbounded" },
  )
  // Always-fresh providers must not delay the list they appear in, and an offline gateway must not hold every model
  // request for the discovery timeout. Fetch in the background; the provider and model updates refresh open clients.
  // The reload publishes those updates, which asks clients to read the list again: the short window keeps that read
  // from starting the next fetch forever.
  const now = Date.now()
  yield* Effect.forEach(
    unique.filter((target) => target.force && (ProviderDiscovery.readAt(target.baseURL) ?? 0) + FORCE_REFRESH_MS <= now),
    (target) => {
      const key = target.baseURL.trim().replace(/\/+$/, "").toLowerCase()
      if (refreshing.has(key)) return Effect.void
      refreshing.add(key)
      return Effect.forkDetach(
        ProviderDiscovery.refresh(target).pipe(
          Effect.flatMap((fetched) =>
            fetched
              ? Effect.all([providers.reload(), models.reload()], { discard: true })
              : Effect.void,
          ),
          Effect.catchCause(() => Effect.void),
          Effect.ensuring(Effect.sync(() => refreshing.delete(key))),
        ),
      )
    },
    { discard: true },
  )
  if (!fetched.some(Boolean)) return
  // Rebuilding the models alone re-seeds them from the provider definitions that were built before the fetch. The
  // provider transforms must run again so they can read the discovery cache and attach the real levels.
  yield* providers.reload()
  yield* models.reload()
})

// A model selector opens can arrive faster than the gateway answers; one request per endpoint is enough.
const refreshing = new Set<string>()

// Discovery reloads publish updates that make clients read the model list again. Re-reading is not a new open, so
// always-fresh providers get one gateway read per window instead of one per read of the list.
const FORCE_REFRESH_MS = 30_000
