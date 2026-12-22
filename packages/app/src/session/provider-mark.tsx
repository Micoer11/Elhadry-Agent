import { Match, Switch } from "solid-js"
import { FreeMark, Mark } from "@elhadry/ui/logo"
import { ProviderIcon } from "@elhadry/ui/provider-icon"
import { resolveProviderIconID } from "@/providers/models/provider-icon-id"
import { useLanguage } from "@/runtime/i18n/language"

/**
 * Small mark beside a session showing the provider its model belongs to. Elhadry Free models use the
 * E-with-star app mark in white; other providers (and those without a logo of their own) use the app star.
 */
export function SessionProviderMark(props: { providerID?: string; class?: string }) {
  const language = useLanguage()
  const icon = () => resolveProviderIconID(props.providerID)
  const free = () => props.providerID === "elhadry-free"

  const label = () => {
    if (free()) return language.t("provider.connect.opencode.freeName")

    if (props.providerID === "deepseek-account") return language.t("session.provider.deepseekAccount")

    if (props.providerID === "opencode") return language.t("provider.connect.opencode.name")

    if (props.providerID === "opencode-go") return language.t("provider.connect.opencodeGo.name")

    return language.t("session.provider.mark")
  }

  return (
    <span
      role="img"
      aria-label={label()}
      title={label()}
      data-component="session-provider-mark"
      data-provider={props.providerID}
      class={`inline-flex size-3.5 shrink-0 items-center justify-center text-v2-icon-icon-base ${props.class ?? ""}`}
    >
      <Switch>
        <Match when={free()}>
          <span class="contents" style={{ "--icon-strong-base": "#ffffff" }}>
            <FreeMark class="size-full" />
          </span>
        </Match>
        <Match when={icon()} keyed>
          {(id) => <ProviderIcon id={id} width={14} height={14} class="size-full" aria-hidden="true" />}
        </Match>
        <Match when={true}>
          <Mark class="size-full" />
        </Match>
      </Switch>
    </span>
  )
}
