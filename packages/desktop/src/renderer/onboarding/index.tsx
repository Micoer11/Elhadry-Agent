import {
  loadLocaleDict,
  ServerConnection,
  useCurrentRoute,
  useGlobal,
  useLanguage,
  useServers,
  useTabs,
  type Locale,
} from "@elhadry/app/desktop"
import { createResource, createSignal, Show } from "solid-js"
import type { ElectronAPI } from "../api-types"
import { FirstLaunchLanguagePicker } from "./language-picker"

export function DesktopFirstLaunchOnboarding(props: {
  api: ElectronAPI
  initialUrl: string
  pending: boolean
  onReady: () => void
}) {
  const server = useServers()
  const global = useGlobal()
  const tabs = useTabs()
  const route = useCurrentRoute()
  const language = useLanguage()

  const [picking, setPicking] = createSignal(false)
  const [confirming, setConfirming] = createSignal(false)

  const sidecar = ServerConnection.Key.make("sidecar")

  async function prepareDefaultProject(directory: string) {
    console.info("[desktop-onboarding] preparing first launch project", { directory })
    const connection = server.list.find((connection) => ServerConnection.key(connection) === sidecar)

    if (connection) {
      const data = global.ensureServerCtx(connection).data
      // Load the initial provider/model state before the draft transition exposes the composer.
      await Promise.all([data.location.provider.sync({ directory }), data.location.model.sync({ directory })])
    }

    const projects = server.projects.forServer(sidecar)
    projects.open(directory)
    projects.touch(directory)
  }

  async function confirmLanguage(locale: Locale) {
    if (confirming()) return

    setConfirming(true)
    setPicking(false)

    try {
      await loadLocaleDict(locale).catch(() => undefined)
      language.setLocale(locale)

      const directory = await props.api.finishFirstLaunchOnboarding(true)

      if (directory) await prepareDefaultProject(directory)
    } catch (error) {
      console.error("[desktop-onboarding] first launch confirmation failed", error)
    } finally {
      setConfirming(false)
      props.onReady()
    }
  }

  const [completed] = createResource(async () => {
    try {
      if (!props.pending) return

      await Promise.all([tabs.ready.promise, tabs.recentReady.promise].map((p) => p ?? Promise.resolve()))

      const shouldTrigger =
        props.initialUrl === "/" &&
        route().type === "root" &&
        tabs.store.length === 0 &&
        server.list.some(ServerConnection.builtin)

      console.info("[desktop-onboarding] first launch onboarding evaluated", {
        pending: props.pending,
        shouldTrigger,
        initialUrl: props.initialUrl,
        tabs: tabs.store.length,
        servers: server.list.map(ServerConnection.key),
      })

      if (shouldTrigger) {
        // Wait for the language screen before creating the default project so it can be chosen
        // in the user's language. The screen itself calls finishFirstLaunchOnboarding.
        setPicking(true)

        return null
      }

      await props.api.finishFirstLaunchOnboarding(false)
    } finally {
      if (!picking()) props.onReady()
    }

    return null
  })

  return (
    <>
      {completed()}
      <Show when={picking()}>
        <FirstLaunchLanguagePicker confirming={confirming()} onConfirm={(locale) => void confirmLanguage(locale)} />
      </Show>
    </>
  )
}
