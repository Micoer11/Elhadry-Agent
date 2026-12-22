import { describe, expect, test } from "bun:test"
import { pickDefaultModel } from "./default"

const free = {
  id: "elhadry-free",
  models: {
    "~recursive/flint-latest:free": { id: "~recursive/flint-latest:free", name: "Recursive: Flint Latest (free)" },
    "kilo-auto/free": { id: "kilo-auto/free", name: "Auto Free" },
  },
}

const other = {
  id: "other",
  models: {
    "first-other": { id: "first-other", name: "First Other" },
  },
}

const fetched = [
  { id: "~recursive/flint-latest:free", providerID: "elhadry-free", name: "Recursive: Flint Latest (free)" },
  { id: "kilo-auto/free", providerID: "elhadry-free", name: "Auto Free" },
  { id: "first-other", providerID: "other", name: "First Other" },
]

describe("model default", () => {
  test("prefers Auto Free from the fetched catalog even when another model is listed first", () => {
    expect(pickDefaultModel({ providers: [other, free], models: fetched, usable: () => true })).toEqual({
      providerID: "elhadry-free",
      modelID: "kilo-auto/free",
    })
  })

  test("falls back to the first model in the fetched catalog without Auto Free", () => {
    const withoutAutoFree = fetched.filter((model) => model.id !== "kilo-auto/free")

    expect(pickDefaultModel({ providers: [free, other], models: withoutAutoFree, usable: () => true })).toEqual({
      providerID: "elhadry-free",
      modelID: "~recursive/flint-latest:free",
    })
  })

  test("skips models that are not usable", () => {
    expect(
      pickDefaultModel({
        providers: [free],
        models: fetched,
        usable: (model) => model.modelID !== "kilo-auto/free",
      }),
    ).toEqual({ providerID: "elhadry-free", modelID: "~recursive/flint-latest:free" })

    expect(
      pickDefaultModel({
        providers: [other, free],
        models: fetched,
        usable: (model) => model.modelID !== "~recursive/flint-latest:free" && model.modelID !== "kilo-auto/free",
      }),
    ).toEqual({ providerID: "other", modelID: "first-other" })
  })

  test("keeps the bundled free provider first when the raw catalog is unavailable", () => {
    expect(pickDefaultModel({ providers: [other, free], usable: () => true })).toEqual({
      providerID: "elhadry-free",
      modelID: "kilo-auto/free",
    })

    const withoutAutoFree = {
      id: "elhadry-free",
      models: { "~recursive/flint-latest:free": free.models["~recursive/flint-latest:free"] },
    }

    expect(pickDefaultModel({ providers: [other, withoutAutoFree], usable: () => true })).toEqual({
      providerID: "elhadry-free",
      modelID: "~recursive/flint-latest:free",
    })
  })
})
