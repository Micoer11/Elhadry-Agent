export type DefaultModelKey = { providerID: string; modelID: string }

type CatalogModel = {
  readonly id: string
  readonly providerID: string
  readonly name?: string
}

type CatalogProvider = {
  readonly id: string
  readonly models: Readonly<Record<string, { readonly id: string; readonly name?: string }>>
}

const AUTO_FREE_ID = "kilo-auto/free"

const AUTO_FREE_NAME = "auto free"

export function isAutoFreeModel(model: { id?: string; modelID?: string; name?: string }) {
  return (
    model.id?.trim().toLowerCase() === AUTO_FREE_ID ||
    model.modelID?.trim().toLowerCase() === AUTO_FREE_ID ||
    model.name?.trim().toLowerCase() === AUTO_FREE_NAME
  )
}

/**
 * Picks a fresh profile's model: Auto Free when the fetched catalog offers it, otherwise the first model in that
 * catalog. `models` is the server's model list in response order; providers are the connected catalog in vendor order.
 */
export function pickDefaultModel(input: {
  readonly providers: readonly CatalogProvider[]
  readonly models?: readonly CatalogModel[]
  readonly usable: (model: DefaultModelKey) => boolean
}): DefaultModelKey | undefined {
  const connected = new Set(input.providers.map((provider) => provider.id))
  const usable = (model: DefaultModelKey) => connected.has(model.providerID) && input.usable(model)

  const fetched = (input.models ?? []).map((model) => ({
    providerID: model.providerID,
    modelID: model.id,
    name: model.name,
  }))
  // Keep the bundled free provider first when the raw list is unavailable or all its entries are hidden.

  const ordered = [
    ...input.providers.filter((provider) => provider.id === "elhadry-free"),
    ...input.providers.filter((provider) => provider.id !== "elhadry-free"),
  ]

  const listed = ordered.flatMap((provider) =>
    Object.values(provider.models).map((model) => ({
      providerID: provider.id,
      modelID: model.id,
      name: model.name,
    })),
  )

  const catalog = fetched.length > 0 ? fetched : listed
  const auto = catalog.find((model) => isAutoFreeModel(model) && usable(model))

  if (auto) return { providerID: auto.providerID, modelID: auto.modelID }
  const first = catalog.find(usable) ?? (catalog === fetched ? listed.find(usable) : undefined)

  return first ? { providerID: first.providerID, modelID: first.modelID } : undefined
}
