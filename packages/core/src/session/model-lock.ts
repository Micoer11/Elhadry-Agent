import type { Model } from "@elhadry/schema/model"

/** Provider ID of the DeepSeek Account integration. */
export const DEEPSEEK_ACCOUNT_PROVIDER_ID = "deepseek-account"

export function isDeepSeekAccountProvider(providerID: string): boolean {
  return providerID === DEEPSEEK_ACCOUNT_PROVIDER_ID
}

/**
 * DeepSeek Account conversations are locked to DeepSeek Account, and other conversations cannot
 * switch to it. Variants of the same model and switches between other providers stay allowed.
 */
export function crossesModelLock(
  from: Pick<Model.Ref, "providerID"> | undefined,
  to: Pick<Model.Ref, "providerID">,
): boolean {
  if (!from) return false
  if (from.providerID === to.providerID) return false
  return isDeepSeekAccountProvider(from.providerID) || isDeepSeekAccountProvider(to.providerID)
}
