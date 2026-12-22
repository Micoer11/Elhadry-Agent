import "@/index.css"
import { DialogProvider } from "@elhadry/ui/context/dialog"
import { FileComponentProvider } from "@elhadry/ui/context/file"
import { Font } from "@elhadry/ui/font"
import { ThemeProvider } from "@elhadry/ui/theme/context"
import { MetaProvider } from "@solidjs/meta"
import { type BaseRouterProps, Router } from "@solidjs/router"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { type Component, createEffect, createRenderEffect, ErrorBoundary, type JSX, on, type ParentProps } from "solid-js"
import { Dynamic } from "solid-js/web"
import { CommandProvider } from "@/shell/commands/command"
import { DesktopCommands } from "@/shell/commands/desktop"
import { GlobalProvider, useGlobal } from "@/runtime/server/runtime"
import { LanguageProvider, UiI18nBridge, useLanguage, type Locale } from "@/runtime/i18n/language"
import { hasLoadedServerLocale, saveServerLocale } from "@/runtime/i18n/server-preferences"
import { usePlatform } from "@/runtime/platform/platform"
import { ServerConnection, ServersProvider } from "@/runtime/server/registry"
import { SettingsProvider } from "@/settings/model"
import { TabsProvider } from "@/shell/tabs/tabs"
import { ErrorPage } from "@/shell/errors/error"
import { AppRoutes, File, preloadRoute } from "@/shell/routes/routes"
import { ExtensionRoot } from "@/runtime/extension/root"

export { preloadRoute }

function QueryProvider(props: ParentProps) {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnReconnect: false,
        refetchOnWindowFocus: false,
        refetchOnMount: false,
      },
    },
  })

  return <QueryClientProvider client={client}>{props.children}</QueryClientProvider>
}

function LocalePreferenceSync() {
  const language = useLanguage()
  const global = useGlobal()
  const platform = usePlatform()
  const initialLocale = language.locale()

  // Keep the server's shared locale in step so a web link opened from the desktop app starts in
  // the same language. Web clients are already seeded from the server before first render, so
  // they only publish changes; the desktop publishes its starting language too.
  createEffect(
    on([language.locale, () => global.servers.list()], ([locale]) => {
      const sidecar = global.servers.list().find((item) => item.type === "sidecar")
      const base = sidecar?.http.url ?? platform.currentServerUrl

      if (!base) return
      // A web client that could not read the shared preference keeps its own language for the
      // session but must not publish it over the desktop's saved choice until the user picks one.

      if (platform.platform === "web" && !hasLoadedServerLocale() && locale === initialLocale) return
      // The desktop sidecar hides its credential behind the main-process header injection. A web
      // connection can carry its own password for non-loopback servers.

      const connection = sidecar
        ? undefined
        : global.servers.list().find((item) => item.type === "http" && item.http.url === base)

      const password = connection?.type === "http" ? connection.http.password : undefined
      void saveServerLocale(base, locale, password)
    }),
  )

  return null
}

function BodyTypography() {
  createRenderEffect(() => {
    if (typeof document === "undefined") return
    document.body.classList.remove("text-12-regular")
    document.body.classList.add("font-(family-name:--font-family-text)", "text-[13px]", "font-[440]")
  })

  return null
}

export function AppBaseProviders(
  props: ParentProps<{
    locale?: Locale
    onNativeTranslations?: Parameters<typeof LanguageProvider>[0]["onNativeTranslations"]
    onThemeApplied?: (mode: "light" | "dark", scheme: "system" | "light" | "dark") => void
  }>,
) {
  return (
    <MetaProvider>
      <Font />
      <ThemeProvider
        onThemeApplied={(_, mode, scheme) => {
          props.onThemeApplied?.(mode, scheme)
        }}
      >
        <LanguageProvider locale={props.locale} onNativeTranslations={props.onNativeTranslations}>
          <UiI18nBridge>
            <ErrorBoundary
              fallback={(error) => {
                void import("@sentry/solid").then(({ captureException }) => captureException(error))

                return <ErrorPage error={error} />
              }}
            >
              <QueryProvider>
                <DialogProvider>
                  <ExtensionRoot>
                    <FileComponentProvider component={File}>{props.children}</FileComponentProvider>
                  </ExtensionRoot>
                </DialogProvider>
              </QueryProvider>
            </ErrorBoundary>
          </UiI18nBridge>
        </LanguageProvider>
      </ThemeProvider>
    </MetaProvider>
  )
}

export function AppInterface(props: {
  children?: JSX.Element
  canonicalLocalServer?: ServerConnection.Key
  servers?: Array<ServerConnection.Any>
  router?: Component<BaseRouterProps>
}) {
  // The visual layout lives in the router root so it remains mounted across
  // route changes. Draft and session routes override only their server-bound data
  // providers beneath it.
  const Root = (rootProps: ParentProps) => (
    <TabsProvider>
      <GlobalProvider>
        <LocalePreferenceSync />
        <BodyTypography />
        <CommandProvider>
          <DesktopCommands />
          {props.children}
          {rootProps.children}
        </CommandProvider>
      </GlobalProvider>
    </TabsProvider>
  )

  return (
    <ServersProvider canonicalLocalServer={props.canonicalLocalServer} servers={props.servers}>
      <SettingsProvider>
        <Dynamic component={props.router ?? Router} root={Root}>
          <AppRoutes />
        </Dynamic>
      </SettingsProvider>
    </ServersProvider>
  )
}
