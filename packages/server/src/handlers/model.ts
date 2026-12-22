import { Model } from "@elhadry/core/model"
import { ModelsDev } from "@elhadry/core/models-dev"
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
      .handle(
        "model.refresh",
        Effect.fn(function* () {
          yield* awaitPlugins
          const modelsDev = yield* ModelsDev.Service
          const refreshed = yield* modelsDev.refresh(true)
          if (refreshed) {
            const providers = yield* Provider.Service
            const models = yield* Model.Service
            yield* providers.reload()
            yield* models.reload()
          }
          return yield* response(Effect.succeed({ refreshed }))
        }),
      )
  }),
)

// A model configured before its provider advertised reasoning levels reaches the window without them. Every model
// list request asks discovery to refresh the providers that still need it, in the background: the response serves
// the current catalog immediately, and a successful discovery reload publishes the updates that make open clients
// read the list again. A failed read leaves the current catalog untouched. Always-fresh providers get one gateway
// read per window so those follow-up reads do not start the next fetch forever.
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
  const now = Date.now()
  yield* Effect.forEach(
    unique,
    (target) => {
      const key = target.baseURL.trim().replace(/\/+$/, "").toLowerCase()
      if (refreshing.has(key)) return Effect.void
      if (target.force && (ProviderDiscovery.readAt(target.baseURL) ?? 0) + FORCE_REFRESH_MS > now) return Effect.void
      refreshing.add(key)
      return Effect.forkDetach(
        ProviderDiscovery.refresh(target).pipe(
          // Rebuilding the models alone re-seeds them from provider definitions built before the fetch. The provider
          // transforms must run again so they can read the discovery cache and attach the real levels.
          Effect.flatMap((fetched) =>
            fetched ? Effect.all([providers.reload(), models.reload()], { discard: true }) : Effect.void,
          ),
          Effect.catchCause(() => Effect.void),
          Effect.ensuring(Effect.sync(() => refreshing.delete(key))),
        ),
      )
    },
    { discard: true },
  )
})

// A model selector opens can arrive faster than the gateway answers; one request per endpoint is enough.
const refreshing = new Set<string>()

// Discovery reloads publish updates that make clients read the model list again. Re-reading is not a new open, so
// always-fresh providers get one gateway read per window instead of one per read of the list.
const FORCE_REFRESH_MS = 30_000
