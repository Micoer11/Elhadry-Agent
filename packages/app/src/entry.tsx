// @refresh reload

import "@/runtime/polyfills"
import { init } from "@sentry/solid"
import { render } from "solid-js/web"
import { AppBaseProviders, AppInterface } from "@/app"
import { loadInitialLocale, loadLocaleDict, normalizeLocale, type Locale } from "@/runtime/i18n/language"
import { loadServerLocale } from "@/runtime/i18n/server-preferences"
import { PlatformProvider } from "@/runtime/platform/platform"
import { createWebPlatform } from "@/runtime/platform/web"
import { isStandalone, PwaRoutePersistence, restorePwaRoute } from "@/runtime/platform/pwa"
import { KeyboardInsets } from "@/runtime/platform/keyboard"
import en from "@/runtime/i18n/en"
import { authFromToken } from "@/runtime/server/api"
import pkg from "../package.json"
import { ServerConnection } from "@/runtime/server/registry"

const getRootNotFoundError = () => en["error.dev.rootNotFound"]

const root = document.getElementById("root")

if (!(root instanceof HTMLElement) && import.meta.env.DEV) {
  throw new Error(getRootNotFoundError())
}

// The app already carries its own Arabic and English copy. Browser machine translation rewrites that copy on top of
// the layout — breaking Arabic shaping, truncation and button labels — so the document opts out before first paint.
document.documentElement.setAttribute("translate", "no")

const clearAuthToken = () => {
  const params = new URLSearchParams(location.search)

  if (!params.has("auth_token")) return
  params.delete("auth_token")
  history.replaceState(null, "", location.pathname + (params.size ? `?${params}` : "") + location.hash)
}

const web = createWebPlatform(pkg.version)

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener(
    "load",
    () => {
      const hadController = Boolean(navigator.serviceWorker.controller)
      let reloading = false
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!hadController || reloading) return
        reloading = true
        window.location.reload()
      })
      void navigator.serviceWorker
        .register("/sw.js", { updateViaCache: "none" })
        .then((registration) => {
          // A worker left waiting by an earlier visit can take over before the user starts working.
          if (registration.waiting) registration.waiting.postMessage({ type: "SKIP_WAITING" })

          return registration.update()
        })
        .catch(() => undefined)
    },
    { once: true },
  )
}

if (import.meta.env.VITE_SENTRY_DSN) {
  init({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT ?? import.meta.env.MODE,
    release: import.meta.env.VITE_SENTRY_RELEASE ?? `web@${pkg.version}`,
    initialScope: {
      tags: {
        platform: "web",
      },
    },
    integrations: (integrations) => {
      return integrations.filter(
        (i) =>
          i.name !== "Breadcrumbs" && !(import.meta.env.OPENCODE_CHANNEL === "prod" && i.name === "GlobalHandlers"),
      )
    },
  })
}

if (root instanceof HTMLElement && root.dataset.elhadryMounted === undefined) {
  // Lazy chunks can import the entry chunk back under a distinct URL, so claim the root before async startup.
  root.dataset.elhadryMounted = ""
  void (async () => {
    let locale: Locale = await loadInitialLocale()
    const serverUrl = web.currentServerUrl
    const tokenAuth = authFromToken(new URLSearchParams(location.search).get("auth_token"))
    const remote = serverUrl ? await loadServerLocale(serverUrl, tokenAuth?.password) : undefined

    if (remote) {
      locale = normalizeLocale(remote)
      await loadLocaleDict(locale).catch(() => undefined)

      try {
        localStorage.setItem("elhadry.global.dat:language", JSON.stringify({ locale }))
      } catch {}
    }

    const auth = tokenAuth
    clearAuthToken()
    const standalone = isStandalone()
    root.dataset.standalone = String(standalone)

    if (standalone) restorePwaRoute()

    const server: ServerConnection.Http | undefined = web.currentServerUrl
      ? {
          type: "http",
          authToken: !!auth,
          http: {
            url: web.currentServerUrl,
            ...auth,
          },
        }
      : undefined

    render(
      () => (
        <PlatformProvider value={web.platform}>
          <AppBaseProviders locale={locale}>
            <AppInterface
              canonicalLocalServer={server ? ServerConnection.key(server) : undefined}
              servers={server ? [server] : []}
            >
              <KeyboardInsets />
              {standalone && <PwaRoutePersistence />}
            </AppInterface>
          </AppBaseProviders>
        </PlatformProvider>
      ),
      root,
    )
  })()
}
