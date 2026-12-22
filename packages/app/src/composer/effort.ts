import type { useLanguage } from "@/runtime/i18n/language"

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/** Localized label for a model reasoning-effort variant; unknown provider values keep their name. */
export function effortLabel(language: ReturnType<typeof useLanguage>, value: string | undefined) {
  if (!value) return language.t("composer.model.effort.default")
  const source = capitalize(value)

  switch (value.toLowerCase()) {
    case "minimal":
      return language.tDynamic("composer.model.effort.minimal", source)
    case "low":
      return language.tDynamic("composer.model.effort.low", source)
    case "medium":
      return language.tDynamic("composer.model.effort.medium", source)
    case "high":
      return language.tDynamic("composer.model.effort.high", source)
    case "xhigh":
      return language.tDynamic("composer.model.effort.xhigh", source)
    case "max":
      return language.tDynamic("composer.model.effort.max", source)
    case "none":
      return language.tDynamic("composer.model.effort.none", source)
  }

  return source
}
