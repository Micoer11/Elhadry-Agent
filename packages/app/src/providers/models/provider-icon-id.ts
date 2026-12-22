import { iconNames, type IconName } from "@elhadry/ui/icons/provider"

// Providers whose id differs from the bundled icon that represents them.
const aliases = new Map<string, string>([["deepseek-account", "deepseek"]])

/** Resolves a provider id to a bundled provider logo, or undefined when the provider has no logo of its own. */
export function resolveProviderIconID(id: string | undefined): IconName | undefined {
  if (!id) return undefined
  const candidate = aliases.get(id) ?? id
  // `synthetic` is the generic fallback sprite, not a provider logo: those providers use the app mark.

  if (candidate === "synthetic") return undefined

  return iconNames.find((name) => name === candidate)
}
