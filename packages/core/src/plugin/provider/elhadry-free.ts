import { define } from "@elhadry/plugin/effect/plugin"
import { Effect } from "effect"
import { Model } from "../../model.js"
import { ProviderDiscovery } from "../../provider-discovery.js"
import { Variant } from "../../variant.js"

export const providerID = "elhadry-free"
export const baseURL = "https://api.kilo.ai/api/gateway/v1"
const packageName = "@elhadry/ai/providers/openai-compatible"

/**
 * The free models Kilo's gateway serves change without a release of this app, so the provider owns no fixed catalog.
 * It reads the shared discovery cache that the model list refreshes and keeps only models whose advertised name says
 * they are free. `discovery: "always"` asks the server to re-read the gateway whenever the model list opens.
 */
export function make(options: { readonly baseURL?: string } = {}) {
  const endpoint = options.baseURL ?? baseURL
  // Keep the last inventory through a failed or expired refresh, so an offline start does not empty the provider.
  const inventory = { models: [] as readonly ProviderDiscovery.Model[] }
  return define({
    id: "opencode.provider.elhadry.free",
    effect: Effect.fn(function* (ctx) {
      yield* ctx.provider.transform((providers) => {
        const discovered = ProviderDiscovery.cached(endpoint)
        if (discovered) inventory.models = discovered
        const free = inventory.models.filter((model) => (model.name ?? "").toLowerCase().includes("free"))
        const current = providers.get(providerID)?.provider
        for (const model of providers.get(providerID)?.models.values() ?? []) {
          providers.models.remove(providerID, model.id)
        }
        providers.update(providerID, (provider) => {
          provider.name = "Elhadry Agent Free"
          provider.activation = "enabled"
          provider.package = packageName
          // Keep a token the user configured; the gateway serves free models without one today but may not later.
          provider.settings = {
            ...current?.settings,
            baseURL: endpoint,
            provider: providerID,
            discovery: "always",
          }
          provider.headers = current?.headers
          provider.integrationID = undefined
        })
        for (const item of free) {
          providers.models.update(providerID, Model.ID.make(item.id), (model) => {
            model.modelID = Model.ID.make(item.id)
            model.name = item.name ?? item.id
            model.capabilities = {
              tools: item.capabilities?.tools ?? false,
              input: item.capabilities?.input ? [...item.capabilities.input] : ["text"],
              output: item.capabilities?.output ? [...item.capabilities.output] : ["text"],
              ...(item.capabilities?.temperature === undefined
                ? {}
                : { temperature: item.capabilities.temperature }),
            }
            if (item.limit?.context) model.limit.context = item.limit.context
            if (item.limit?.input) model.limit.input = item.limit.input
            if (item.limit?.output) model.limit.output = item.limit.output
            if (item.reasoning)
              model.variants = [
                ...Variant.resolve(
                  { ...model, package: packageName },
                  Variant.supports(item.reasoning),
                ),
              ]
          })
        }
      })
    }),
  })
}

export const ElhadryFreePlugin = make()
