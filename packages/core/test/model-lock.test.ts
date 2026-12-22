import { describe, expect, test } from "bun:test"
import { Provider } from "@elhadry/schema/provider"
import {
  crossesModelLock,
  DEEPSEEK_ACCOUNT_PROVIDER_ID,
  isDeepSeekAccountProvider,
} from "../src/session/model-lock.js"

const ref = (providerID: string) => ({ providerID: Provider.ID.make(providerID) })

describe("DeepSeek Account model lock", () => {
  test("only recognizes the DeepSeek Account provider", () => {
    expect(DEEPSEEK_ACCOUNT_PROVIDER_ID).toBe("deepseek-account")
    expect(isDeepSeekAccountProvider("deepseek-account")).toBe(true)
    expect(isDeepSeekAccountProvider("deepseek")).toBe(false)
    expect(isDeepSeekAccountProvider("openai")).toBe(false)
  })

  test("leaves switches between other providers and within a provider untouched", () => {
    expect(crossesModelLock(ref("openai"), ref("anthropic"))).toBe(false)
    expect(crossesModelLock(ref("openai"), ref("openai"))).toBe(false)
    expect(crossesModelLock(ref("deepseek"), ref("openai"))).toBe(false)
    expect(crossesModelLock(ref("deepseek"), ref("deepseek"))).toBe(false)
    expect(crossesModelLock(ref("deepseek-account"), ref("deepseek-account"))).toBe(false)
  })

  test("blocks conversation switches across the DeepSeek Account boundary", () => {
    expect(crossesModelLock(ref("deepseek-account"), ref("openai"))).toBe(true)
    expect(crossesModelLock(ref("deepseek-account"), ref("deepseek"))).toBe(true)
    expect(crossesModelLock(ref("openai"), ref("deepseek-account"))).toBe(true)
    expect(crossesModelLock(ref("deepseek"), ref("deepseek-account"))).toBe(true)
  })

  test("allows drafts and sessions without a model to choose any provider", () => {
    expect(crossesModelLock(undefined, ref("deepseek-account"))).toBe(false)
    expect(crossesModelLock(undefined, ref("openai"))).toBe(false)
  })
})
