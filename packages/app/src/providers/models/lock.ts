export const DEEPSEEK_ACCOUNT_PROVIDER_ID = "deepseek-account"

export type ModelLockReason = "fromDeepSeek" | "toDeepSeek"

export function isDeepSeekAccountProvider(providerID: string | undefined): boolean {
  return providerID === DEEPSEEK_ACCOUNT_PROVIDER_ID
}

/**
 * DeepSeek Account conversations are locked to DeepSeek Account, and other conversations cannot
 * switch to it. Variants of the same model and switches between other providers stay allowed.
 */
export function crossesModelLock(fromProviderID: string | undefined, toProviderID: string | undefined): boolean {
  if (!fromProviderID || !toProviderID) return false

  if (fromProviderID === toProviderID) return false

  return isDeepSeekAccountProvider(fromProviderID) || isDeepSeekAccountProvider(toProviderID)
}

export function modelLockReason(
  fromProviderID: string | undefined,
  toProviderID: string | undefined,
): ModelLockReason | undefined {
  if (!crossesModelLock(fromProviderID, toProviderID)) return

  return isDeepSeekAccountProvider(fromProviderID) ? "fromDeepSeek" : "toDeepSeek"
}

export function modelLockKey(reason: ModelLockReason) {
  return reason === "fromDeepSeek" ? "model.lock.fromDeepSeek" : "model.lock.toDeepSeek"
}
