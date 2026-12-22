import { useLanguage, type Locale } from "@elhadry/app/desktop"
import { Button } from "@elhadry/ui/button"
import { Icon } from "@elhadry/ui/icon"
import { IconButton } from "@elhadry/ui/icon-button"
import { createSignal, onCleanup, onMount, Show } from "solid-js"

// The two languages this build ships. The picker stays a horizontal left-to-right carousel even
// when Arabic is selected so the selected label always sits in the same central slot.
const CHOICES: readonly Locale[] = ["en", "ar"]

export function FirstLaunchLanguagePicker(props: { confirming: boolean; onConfirm: (locale: Locale) => void }) {
  const language = useLanguage()
  const [selected, setSelected] = createSignal<Locale>(language.locale() === "ar" ? "ar" : "en")

  const choose = (locale: Locale) => {
    if (props.confirming) return
    setSelected(locale)
    language.setLocale(locale)
  }

  const shift = (direction: -1 | 1) => {
    if (props.confirming) return
    const index = CHOICES.indexOf(selected())
    const next = CHOICES[(index + direction + CHOICES.length) % CHOICES.length]

    if (next) choose(next)
  }

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return

      if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        event.preventDefault()
        shift(-1)
      } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        event.preventDefault()
        shift(1)
      } else if (event.key === "Enter") {
        event.preventDefault()

        if (!props.confirming) props.onConfirm(selected())
      }
    }

    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => window.removeEventListener("keydown", onKeyDown))
  })

  const other = () => (selected() === "en" ? "ar" : "en")

  return (
    <div
      data-component="first-launch-language"
      dir="ltr"
      class="fixed inset-0 z-[200] flex select-none flex-col items-center justify-center gap-14 bg-v2-background-bg-base text-v2-text-text-contrast"
    >
      <div class="text-[15px] lowercase tracking-[0.32em] text-v2-text-text-faint" style={{ "padding-left": "0.32em" }}>
        {language.t("onboarding.language.prompt")}
      </div>
      <div class="flex w-full max-w-[820px] items-center justify-center gap-12">
        <IconButton
          variant="ghost"
          size="large"
          aria-label={language.t("onboarding.language.previous")}
          disabled={props.confirming}
          icon={<Icon name="chevron-left" class="size-9" style={{ transform: "none" }} />}
          onClick={() => shift(-1)}
        />
        <div class="grid flex-1 grid-cols-[1fr_auto_1fr] items-center gap-8">
          <div class="flex justify-end">
            <Show when={selected() === "ar"}>
              <button
                type="button"
                data-action="language-option"
                class="text-[28px] font-[500] leading-none text-v2-text-text-faint transition-colors hover:text-v2-text-text-muted focus-visible:outline-none"
                onClick={() => choose(other())}
              >
                {language.label(other())}
              </button>
            </Show>
          </div>
          <div class="min-w-[300px] text-center">
            <div
              data-slot="selected-language"
              class="text-[64px] font-[560] leading-none tracking-[-0.03em] text-v2-text-text-contrast"
            >
              {language.label(selected())}
            </div>
          </div>
          <div class="flex justify-start">
            <Show when={selected() === "en"}>
              <button
                type="button"
                data-action="language-option"
                class="text-[28px] font-[500] leading-none text-v2-text-text-faint transition-colors hover:text-v2-text-text-muted focus-visible:outline-none"
                onClick={() => choose(other())}
              >
                {language.label(other())}
              </button>
            </Show>
          </div>
        </div>
        <IconButton
          variant="ghost"
          size="large"
          aria-label={language.t("onboarding.language.next")}
          disabled={props.confirming}
          icon={<Icon name="chevron-right" class="size-9" style={{ transform: "none" }} />}
          onClick={() => shift(1)}
        />
      </div>
      <Button
        variant="submit"
        size="large"
        disabled={props.confirming}
        onClick={() => props.onConfirm(selected())}
      >
        {props.confirming ? language.t("common.loading") : language.t("onboarding.language.confirm")}
      </Button>
    </div>
  )
}
