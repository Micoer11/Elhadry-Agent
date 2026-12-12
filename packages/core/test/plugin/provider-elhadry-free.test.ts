import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Model } from "@elhadry/core/model"
import { Plugin } from "@elhadry/core/plugin"
import { PluginHost } from "@elhadry/core/plugin/host"
import { ProviderPlugins } from "@elhadry/core/plugin/provider"
import { make, providerID } from "@elhadry/core/plugin/provider/elhadry-free"
import { Provider } from "@elhadry/core/provider"
import { ProviderDiscovery } from "@elhadry/core/provider-discovery"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

describe("ElhadryFreePlugin", () => {
  test("is registered", () => {
    expect(ProviderPlugins.map((item) => item.id)).toContain("opencode.provider.elhadry.free")
  })

  it.effect("keeps only models whose advertised name says free", () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            fetch: () =>
              Response.json({
                data: [
                  {
                    id: "paid/model",
                    name: "Paid Model",
                    context_length: 4_000,
                    supported_parameters: ["tools"],
                  },
                  {
                    id: "free/router",
                    name: "Free Router",
                    context_length: 128_000,
                    supported_parameters: ["tools", "temperature"],
                    architecture: { input_modalities: ["text", "image"] },
                  },
                  {
                    id: "free/other:free",
                    name: "Other (Free)",
                    context_length: 32_000,
                  },
                ],
              }),
          }),
        ),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const baseURL = `${server.url.origin}/v1`
      yield* ProviderDiscovery.refresh({ baseURL })
      const plugin = yield* Plugin.Service
      const host = yield* PluginHost.make(plugin)
      yield* make({ baseURL }).effect(host)

      const providers = yield* Provider.Service
      const record = (yield* providers.snapshot()).records.get(Provider.ID.make(providerID))
      expect(record?.provider.name).toBe("Personal Agent Free")
      expect([...(record?.models.keys() ?? [])].sort()).toEqual([
        Model.ID.make("free/other:free"),
        Model.ID.make("free/router"),
      ])
      expect(record?.models.get(Model.ID.make("free/router"))?.capabilities).toEqual({
        tools: true,
        input: ["text", "image"],
        output: ["text"],
        temperature: true,
      })
      expect(record?.models.get(Model.ID.make("free/router"))?.limit.context).toBe(128_000)
    }),
  )
})
