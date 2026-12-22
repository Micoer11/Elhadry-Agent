import { createEffect, createMemo, createResource, Match, onCleanup, onMount, Show, Switch, untrack } from "solid-js"
import { createStore, unwrap } from "solid-js/store"
import { Dynamic, Portal } from "solid-js/web"
import { useLocation, useNavigate } from "@solidjs/router"
import { IconButton } from "@elhadry/ui/icon-button"
import { Icon } from "@elhadry/ui/icon"
import { Keybind } from "@elhadry/ui/keybind"
import { Logo, Mark } from "@elhadry/ui/logo"
import { Tooltip } from "@elhadry/ui/tooltip"

import { LayoutRoute, useLayout } from "@/shell/state/layout"
import { usePlatform } from "@/runtime/platform/platform"
import { useCommand } from "@/shell/commands/command"
import { useLanguage } from "@/runtime/i18n/language"
import { useSettings } from "@/settings/model"
import { WindowsAppMenu } from "./windows-menu"
import { applyPath, backPath, forwardPath, type HistoryLocation } from "./history"
import { TitlebarTabStrip } from "@/shell/titlebar/tab-strip"
import { ShellSidebar } from "@/shell/sidebar/sidebar"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMediaQuery } from "@solid-primitives/media"
import { readSessionTabsRemovedDetail, SESSION_TABS_REMOVED_EVENT } from "@/shell/titlebar/session-events"
import { useGlobal } from "@/runtime/server/runtime"
import { ServerConnection } from "@/runtime/server/registry"
import { tabKey, useTabs } from "@/shell/tabs/tabs"
import type { ComposerState } from "@/composer/persistence"
import "./titlebar.css"
import { TitlebarRightMount } from "@/shell/titlebar/right-slot"
import { MobileDrawer, MobileDrawerContent, MobileDrawerLabel, MobileDrawerTrigger } from "@/shell/mobile-drawer"
import { sessionTabTitle } from "./tab-title"
import { SessionTabAvatar } from "@/shell/layout/session-tab-avatar"
import { SessionProgressIndicatorV2 } from "@elhadry/session-ui/v2/session-progress-indicator-v2"
import { RecentlyClosedTabsMenu } from "./recently-closed-tabs-menu"
import { useSettingsDialog } from "@/settings/command"
import { rootSession } from "@/shell/routes/session"
import { TitlebarItem } from "@elhadry/gui-extensions/sdk"
import { useExtensionHost } from "@/runtime/extension/host"
import { TitlebarItems, TitlebarProgress, useTitlebarItems } from "@/runtime/extension/titlebar-items"
import devIcon from "../../../../desktop/icons/dev/64x64.png"
import betaIcon from "../../../../desktop/icons/beta/64x64.png"

const titlebarHeight = 36

const windowsTitlebarHeight = 44 // Includes the content inset; matches the native Windows overlay.

// Native controls: 14px left inset, two 20px button pitches, and a 14px button.
const macTrafficLightsBaseWidth = 68

const macTrafficLightsTopClearance = 28

// iOS blurs page content just below the status bar in Home Screen web apps, so with a top safe area the phone
// titlebar row stays 16px clear of it, as ChatGPT's phone header does. Without one, 8px matches the content gap below.
const mobileTopClearance = "max(8px, min(16px, env(safe-area-inset-top, 0px) * 1000))"

export function Titlebar(props: {
  verticalTabs?: { mount?: HTMLElement }
  sidebarOpen?: boolean
  /** Hides the sidebar toggle while settings owns the window, since the sidebar folds automatically there. */
  sidebarToggleHidden?: boolean
  onToggleSidebar?: () => void
}) {
  const platform = usePlatform()
  const command = useCommand()
  const language = useLanguage()
  const settings = useSettings()
  const openSettings = useSettingsDialog()
  const navigate = useNavigate()
  const location = useLocation()
  const mobile = createMediaQuery("(max-width: 767px)")
  const bottom = createMemo(() => mobile() && settings.general.mobileTitlebarPosition() === "bottom")
  const mobileTop = createMemo(() => platform.platform === "web" && mobile() && !bottom())

  const mac = createMemo(() => platform.platform === "desktop" && platform.os === "macos")
  const windows = createMemo(() => platform.platform === "desktop" && platform.os === "windows")
  const linux = createMemo(() => platform.platform === "desktop" && platform.os === "linux")
  const macTrafficLights = createMemo(() => mac() && !platform.windowFullscreen?.())
  const macVerticalTabs = createMemo(() => mac() && !!props.verticalTabs)
  const zoom = () => platform.webviewZoom?.() ?? 1

  const minHeight = () => {
    if (windows()) return `${windowsTitlebarHeight}px`

    if (mac()) return `${titlebarHeight / zoom()}px`

    return undefined
  }

  const [history, setHistory] = createStore<{
    stack: HistoryLocation[]
    index: number
    action: "back" | "forward" | undefined
  }>({
    stack: [],
    index: 0,
    action: undefined,
  })

  const path = () => `${location.pathname}${location.search}${location.hash}`

  createEffect(() => {
    const current = { url: path(), state: location.state }

    untrack(() => {
      const next = applyPath(history, current)

      if (next === history) return
      setHistory(next)
    })
  })

  const titlebarItems = useTitlebarItems()
  const hideVerticalTitlebar = createMemo(() => !!props.verticalTabs && !windows())

  const back = () => {
    const next = backPath(history)

    if (!next) return
    setHistory(next.state)
    navigate(next.to.url, { state: unwrap(next.to.state) })
  }

  const forward = () => {
    const next = forwardPath(history)

    if (!next) return
    setHistory(next.state)
    navigate(next.to.url, { state: unwrap(next.to.state) })
  }

  command.register(() => [
    {
      id: "common.goBack",
      title: language.t("common.goBack"),
      category: language.t("command.category.view"),
      keybind: "mod+[",
      onSelect: back,
    },
    {
      id: "common.goForward",
      title: language.t("common.goForward"),
      category: language.t("command.category.view"),
      keybind: "mod+]",
      onSelect: forward,
    },
  ])

  return (
    <header
      data-slot="titlebar-v2"
      hidden={hideVerticalTitlebar()}
      dir="ltr"
      classList={{
        "shrink-0 relative flex flex-row h-9 bg-v2-background-bg-deep overflow-visible": true,
        "order-last": bottom(),
      }}
      style={{
        height: windows()
          ? `${windowsTitlebarHeight}px`
          : platform.platform === "web"
            ? bottom()
              ? "calc(28px + max(8px, var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px))))"
              : mobileTop()
                ? `calc(28px + ${mobileTopClearance} + env(safe-area-inset-top, 0px))`
                : "calc(28px + max(8px, env(safe-area-inset-top, 0px)))"
            : undefined,
        "padding-top": bottom()
          ? "0px"
          : mobileTop()
            ? `calc(${mobileTopClearance} + env(safe-area-inset-top, 0px))`
            : "env(safe-area-inset-top, 0px)",
        "padding-bottom": bottom() ? "var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px))" : "0px",
        "min-height": minHeight(),
        // Keep native macOS traffic lights clear even when the desktop window is narrow.
        "padding-left": macTrafficLights() ? `${macTrafficLightsBaseWidth / zoom()}px` : 0,
      }}
      data-tauri-drag-region
    >
      <TitlebarProgress items={titlebarItems} />
      <Switch>
        <Match when>
          {(_) => {
            const layout = useLayout()
            const global = useGlobal()

            const tabs = useTabs()
            const tabsStore = tabs.store
            const tabsStoreActions = tabs

            const preparing = createMemo(() => {
              const route = layout.route()

              return route.type === "session" && !!tabs.pendingSession(route.server, route.sessionId)
            })

            const [resolvedSession] = createResource(
              () => {
                const route = layout.route()

                if (route.type !== "session") return undefined

                if (preparing()) return undefined
                const conn = global.servers.list().find((item) => ServerConnection.key(item) === route.server)

                return conn ? { route, ctx: global.ensureServerCtx(conn) } : undefined
              },
              async ({ route, ctx }) => {
                const info = await ctx.sdk.api.session
                  .get({ sessionID: route.sessionId })
                  .catch(() => ctx.data.session.get(route.sessionId))

                if (!info) return
                ctx.data.session.remember(info)

                const rootID = await rootSession(info, async (id) => {
                  const cached = ctx.data.session.get(id)

                  if (cached) return cached
                  const ancestor = await ctx.sdk.api.session.get({ sessionID: id })
                  ctx.data.session.remember(ancestor)

                  return ancestor
                })
                  .then((root) => root.id)
                  .catch(() => ctx.data.session.root(info.id))

                return { info, rootID }
              },
            )

            const session = createMemo(() => {
              const route = layout.route()

              if (route.type !== "session") return

              if (preparing()) return
              const conn = global.servers.list().find((item) => ServerConnection.key(item) === route.server)
              const cached = conn ? global.ensureServerCtx(conn).data.session.get(route.sessionId) : undefined

              if (cached) return cached
              const resolved = resolvedSession()

              return resolved?.info.id === route.sessionId ? resolved.info : undefined
            })

            const matchRoute = (route: LayoutRoute) => {
              if (route.type === "root") return

              if (route.type === "draft") {
                return tabsStore.find((item) => item.type === "draft" && item.draftID === route.draftID)
              }

              if (route.type === "session") {
                const main = tabsStore.find(
                  (item) =>
                    item.type === "session" &&
                    item.server === route.server &&
                    (item.sessionId === route.sessionId || item.routeSessionId === route.sessionId),
                )

                if (main) return main
                const s = session()

                if (s?.parentID) {
                  const resolved = resolvedSession()
                  const parentID = resolved?.info.id === s.id ? resolved.rootID : s.parentID

                  const parent = tabsStore.find(
                    (item) => item.type === "session" && item.server === route.server && item.sessionId === parentID,
                  )

                  if (parent) return parent
                }
              }
            }

            const currentTab = () => matchRoute(layout.route())

            createEffect(() => {
              const route = layout.route()

              if (!tabs.ready()) return
              const tab = currentTab()

              if (tab) {
                const current = session()

                if (
                  route.type === "session" &&
                  tab.type === "session" &&
                  (route.sessionId === tab.sessionId || current?.id === route.sessionId)
                ) {
                  tabs.rememberSessionRoute(tab, route.sessionId, current?.parentID)
                }

                tabs.remember(tab)

                return
              }

              if (route.type === "session") {
                if (tabs.pendingSession(route.server, route.sessionId)) {
                  tabsStoreActions.addSessionTab({ server: route.server, sessionId: route.sessionId })

                  return
                }

                const s = session()

                if (!s) return
                const resolved = resolvedSession()

                if (s.parentID && resolved?.info.id !== s.id) return
                const sessionId = resolved?.info.id === s.id ? resolved.rootID : s.id
                const next = { server: route.server, sessionId }
                tabsStoreActions.addSessionTab(next)
              }
            })

            makeEventListener(window, SESSION_TABS_REMOVED_EVENT, (event) => {
              const detail = readSessionTabsRemovedDetail(event)

              if (!detail) return
              tabsStoreActions.removeSessions(detail)
            })

            const openNewTab = () => {
              const route = layout.route()

              switch (route.type) {
                case "session": {
                  const pending = tabs.pendingSession(route.server, route.sessionId)

                  if (pending) {
                    const model = tabs.stateValue<ComposerState>(pending.draft, "prompt")?.model.current()
                    void tabs.newDraft({ server: route.server, directory: pending.draft.directory }, "", model)

                    return
                  }

                  const activeSession = session()

                  if (!activeSession) return

                  const sessionTab = {
                    type: "session" as const,
                    server: route.server,
                    sessionId: activeSession.id,
                  }

                  const model = tabs.stateValue<ComposerState>(sessionTab, "prompt")?.model.current()
                  void tabs.newDraft(
                    { server: sessionTab.server, directory: activeSession.location.directory },
                    "",
                    model,
                  )

                  return
                }

                case "draft": {
                  const activeTab = currentTab()

                  if (activeTab?.type !== "draft") return

                  const model = tabs.stateValue<ComposerState>(activeTab, "prompt")?.model.current()
                  void tabs.newDraft({ server: activeTab.server, directory: activeTab.directory }, "", model)

                  return
                }

                case "settings":
                case "schedules":
                case "connections":
                case "connect":
                case "root": {
                  const selection = layout.home.selection()

                  const conn =
                    global.servers.list().find((item) => ServerConnection.key(item) === selection.server) ??
                    global.servers.list()[0]

                  const ctx = conn ? global.ensureServerCtx(conn) : undefined
                  const projects = ctx?.projects.list() ?? []
                  const synced = ctx?.sync.data.project ?? []

                  const project =
                    projects.find((item) => item.worktree === selection.directory) ??
                    projects.find((item) => item.worktree === ctx?.projects.last()) ??
                    projects[0] ??
                    synced.find((item) => item.worktree === selection.directory) ??
                    synced[0]

                  if (conn && project) {
                    void tabs.newDraft({ server: ServerConnection.key(conn), directory: project.worktree }, "")

                    return
                  }
                }
              }
            }

            command.register("tabs", () => {
              const current = currentTab()

              return [
                {
                  id: "tab.new",
                  category: "tab",
                  title: language.t("command.session.new"),
                  keybind: "mod+t,mod+n",
                  hidden: true,
                  onSelect: openNewTab,
                },
                current && {
                  id: "tab.close",
                  category: "tab",
                  title: language.t("command.tab.close"),
                  keybind: "mod+w",
                  hidden: true,
                  onSelect: () => {
                    tabsStoreActions.closeTab(tabsStore.findIndex((tab) => current === tab))
                  },
                },
                {
                  id: "tab.reopenClosed",
                  category: language.t("command.category.file"),
                  title: language.t("command.tab.reopenClosed"),
                  keybind: "mod+shift+t",
                  onSelect: () => tabsStoreActions.reopenClosedTab(),
                },
              ].filter((v) => v !== undefined)
            })

            const [mobileTabs, setMobileTabs] = createStore({ open: false, settings: false })

            const currentProject = createMemo(() => {
              const tab = currentTab()
              const value = session()

              if (!tab || !value) return
              const conn = global.servers.list().find((item) => ServerConnection.key(item) === tab.server)

              return conn ? global.ensureServerCtx(conn).projects.forSession(value) : undefined
            })

            const currentTitle = () => {
              const tab = currentTab()

              if (!tab) return language.t("command.session.new")

              if (tab.type === "draft") return language.t("session.tab.session")
              const value = session()

              return sessionTabTitle(
                value ? value.title : tabs.info[tabKey(tab)]?.title,
                language.t("session.tab.session"),
              )
            }

            createEffect(() => {
              path()
              mobile()
              setMobileTabs("open", false)
            })

            const sidebarToggleLabel = () =>
              language.t(props.sidebarOpen ? "sidebar.toggle.collapse" : "sidebar.toggle.expand")

            const sidebarToggle = (
              <Tooltip placement="bottom" value={sidebarToggleLabel()} class="shrink-0 [app-region:no-drag]">
                <IconButton
                  type="button"
                  variant="ghost-muted"
                  size="large"
                  class="!size-10 shrink-0 !text-v2-text-text-contrast hover:!text-white"
                  icon={<Icon name="sidebar-right" size="large" />}
                  state={props.sidebarOpen ? "pressed" : undefined}
                  onClick={props.onToggleSidebar}
                  aria-label={sidebarToggleLabel()}
                  aria-pressed={!!props.sidebarOpen}
                />
              </Tooltip>
            )

            const verticalSidebar = (
              <Show when={props.verticalTabs?.mount} keyed>
                {(mount) => (
                  <Portal mount={mount} ref={(element) => (element.className = "flex size-full min-h-0 flex-col")}>
                    <Show when={macVerticalTabs()}>
                      <div
                        class="mb-4 min-h-7 w-full shrink-0"
                        style={{ height: `${macTrafficLightsTopClearance / zoom()}px` }}
                        data-tauri-drag-region
                      />
                    </Show>
                    <ShellSidebar
                      onNewSession={openNewTab}
                      collapsed={!props.sidebarOpen}
                      showBrand={!windows()}
                      onExpandSidebar={props.onToggleSidebar}
                      footer={
                        <Show when={titlebarItems.ids().length > 0}>
                          <div data-slot="vertical-tabs-footer" class="flex w-full flex-col">
                            <TitlebarItems items={titlebarItems} vertical />
                          </div>
                        </Show>
                      }
                    />
                  </Portal>
                )}
              </Show>
            )

            if (windows() && props.verticalTabs) {
              return (
                <>
                  <div
                    data-slot="windows-titlebar"
                    class="flex h-full w-full min-w-0 flex-row items-center [app-region:drag]"
                  >
                    <div
                      class="flex h-full shrink-0 items-center gap-2 transition-[width] duration-200 ease-out"
                      classList={{ "ps-2": !!props.sidebarOpen, "justify-center": !props.sidebarOpen }}
                      style={{ width: props.sidebarOpen ? "268px" : "56px" }}
                    >
                      <Show when={!props.sidebarToggleHidden}>{sidebarToggle}</Show>
                      <Show when={props.sidebarOpen}>
                        {/* Brand stays right beside the sidebar toggle; the inner LTR lockup keeps Mark before the wordmark. */}
                        <div class="flex min-w-0 shrink-0 items-center gap-2 overflow-hidden" dir="ltr">
                          <Mark class="size-5 shrink-0" />
                          <Logo class="h-[18px] w-[132px] shrink-0 text-white" />
                        </div>
                      </Show>
                    </div>
                    <div class="h-full min-w-0 flex-1" data-tauri-drag-region />
                    <WindowControls platform={platform} />
                  </div>
                  {verticalSidebar}
                </>
              )
            }

            return (
              <div
                class="h-full flex-1 overflow-hidden flex flex-row items-center gap-1.5 px-2 md:pe-3"
                classList={{
                  "pt-[max(0px,calc(8px-env(safe-area-inset-top,0px)))]": !bottom() && !windows() && !mobileTop(),
                  "pb-[max(0px,calc(8px-var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px))))]": bottom(),
                  "pl-4": macTrafficLights(),
                }}
              >
                <Show when={!windows() && !mobile() && !props.verticalTabs}>
                  <ChannelIndicator horizontal />
                </Show>
                <Show when={linux()}>
                  <WindowsAppMenu command={command} platform={platform} />
                </Show>
                <Show when={!windows() && !mobile() && props.verticalTabs && !props.sidebarToggleHidden}>
                  {sidebarToggle}
                </Show>
                <Show
                  when={!mobile()}
                  fallback={
                    <MobileDrawer
                      open={mobileTabs.open}
                      onOpenChange={(open) => setMobileTabs("open", open)}
                      onContentPresentChange={(present) => {
                        if (present || !mobileTabs.settings) return
                        setMobileTabs("settings", false)
                        openSettings()
                      }}
                    >
                      <MobileDrawerTrigger
                        data-slot="mobile-tabs-trigger"
                        class="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-[6px] px-2 text-[13px] leading-4 text-v2-text-text-base focus-visible:outline-none [app-region:no-drag]"
                        aria-label={language.t("titlebar.tabs")}
                      >
                        <Show when={currentTab()} fallback={<Icon name="edit" class="shrink-0" />}>
                          {(tab) => (
                            <span
                              data-slot="project-avatar-slot"
                              class="flex size-4 shrink-0 items-center justify-center"
                            >
                              <Show
                                when={session()}
                                fallback={
                                  tab().type === "draft" ? (
                                    <Icon name="edit" />
                                  ) : (
                                    <Show
                                      when={preparing()}
                                      fallback={
                                        <span
                                          class="block size-4 rounded-[3px] border border-v2-border-border-muted"
                                          aria-hidden="true"
                                        />
                                      }
                                    >
                                      <SessionProgressIndicatorV2 />
                                    </Show>
                                  )
                                }
                              >
                                {(value) => (
                                  <SessionTabAvatar
                                    project={currentProject()}
                                    directory={value().location.directory}
                                    sessionId={value().id}
                                    server={tab().server}
                                  />
                                )}
                              </Show>
                            </span>
                          )}
                        </Show>
                        <span data-slot="mobile-tab-title" dir="auto" class="min-w-0 flex-1 truncate text-start">
                          {currentTitle()}
                        </span>
                        <span class="shrink-0 text-v2-text-text-muted">{tabsStore.length}</span>
                      </MobileDrawerTrigger>
                      <MobileDrawerContent>
                        <MobileDrawerLabel class="sr-only">{language.t("titlebar.tabs")}</MobileDrawerLabel>
                        <div data-slot="mobile-tabs-drawer" data-corvu-no-drag>
                          <div data-slot="mobile-tabs-drawer-list">
                            <TitlebarTabStrip
                              orientation="vertical"
                              tabs={tabsStore}
                              currentTab={currentTab()}
                              onNavigate={(tab) => {
                                tabs.select(tab)
                                setMobileTabs("open", false)
                              }}
                              onClose={(tab) => {
                                const index = tabsStore.findIndex((item) => tabKey(item) === tabKey(tab))

                                if (index !== -1) tabsStoreActions.closeTab(index)
                              }}
                              onReorder={(keys) => tabsStoreActions.reorder(keys)}
                            />
                          </div>
                          <button
                            type="button"
                            data-action="mobile-tabs-new-session"
                            class="flex h-7 w-full shrink-0 items-center gap-2 rounded-[6px] px-2 text-[13px] leading-4 text-v2-text-text-base hover:bg-v2-background-bg-layer-02 focus-visible:outline-none focus-visible:bg-v2-background-bg-layer-02"
                            onClick={() => {
                              openNewTab()
                              setMobileTabs("open", false)
                            }}
                          >
                            <Icon name="plus" />
                            {language.t("command.session.new")}
                          </button>
                          <div class="flex shrink-0 flex-col gap-1 border-t border-v2-border-border-muted pt-2">
                            <div class="flex items-center gap-1">
                              <button
                                type="button"
                                data-action="mobile-tabs-settings"
                                class="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-[6px] px-2 text-[13px] leading-4 text-v2-text-text-faint hover:bg-v2-background-bg-layer-02 focus-visible:outline-none focus-visible:bg-v2-background-bg-layer-02"
                                onClick={() => setMobileTabs({ open: false, settings: true })}
                              >
                                <Icon name="settings-gear" size="small" />
                                {language.t("sidebar.settings")}
                              </button>
                            </div>
                          </div>
                        </div>
                      </MobileDrawerContent>
                    </MobileDrawer>
                  }
                >
                  <Show
                    when={props.verticalTabs}
                    fallback={
                      <>
                        <TitlebarTabStrip
                          tabs={tabsStore}
                          currentTab={currentTab()}
                          onNavigate={(tab, el) => {
                            tabs.select(tab)
                            el?.scrollIntoView({ behavior: "instant" })
                          }}
                          onClose={(tab) => {
                            const index = tabsStore.findIndex((item) => tabKey(item) === tabKey(tab))

                            if (index !== -1) tabsStoreActions.closeTab(index)
                          }}
                          onReorder={(keys) => tabsStoreActions.reorder(keys)}
                        />
                        <RecentlyClosedTabsMenu
                          onNewTab={openNewTab}
                          tooltip={
                            <>
                              {language.t("command.session.new")}
                              <Keybind keys={command.keybindParts("tab.new")} variant="neutral" />
                            </>
                          }
                        />
                      </>
                    }
                  >
                    {verticalSidebar}
                  </Show>
                </Show>
                <Show when={!mobile()}>
                  <div class="flex-1" />
                </Show>
                <Show when={!props.verticalTabs}>
                  <div class="relative z-20 flex shrink-0 items-center justify-end gap-0 overflow-visible">
                    <TitlebarItems items={titlebarItems} />
                    <TitlebarRightMount />
                  </div>
                </Show>
                <Show when={windows()}>
                  <WindowControls platform={platform} />
                </Show>
              </div>
            )
          }}
        </Match>
      </Switch>
    </header>
  )
}

function WindowControls(props: { platform: ReturnType<typeof usePlatform> }) {
  const language = useLanguage()
  const [state, setState] = createStore({ maximized: false })

  const refresh = () => {
    const maximized = window.outerWidth >= screen.availWidth - 1 && window.outerHeight >= screen.availHeight - 1
    setState("maximized", maximized)
  }

  onMount(() => {
    refresh()
    onCleanup(makeEventListener(window, "resize", refresh))
  })

  const run = (action: "window.minimize" | "window.toggleMaximize" | "window.close") => {
    void props.platform.runDesktopMenuAction?.(action)
  }

  const buttonClass =
    "flex h-full w-[46px] shrink-0 items-center justify-center text-v2-text-text-base transition-colors focus-visible:outline-none focus-visible:bg-[#ffffff14] [app-region:no-drag]"

  return (
    <div data-component="window-controls" class="flex h-full shrink-0 items-stretch [app-region:no-drag]">
      <Tooltip placement="bottom" value={language.t("titlebar.window.minimize")} class="h-full shrink-0">
        <button
          type="button"
          data-action="window-minimize"
          class={`${buttonClass} hover:bg-[#ffffff14]`}
          aria-label={language.t("titlebar.window.minimize")}
          onClick={() => run("window.minimize")}
        >
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0 5H10" stroke="currentColor" stroke-width="1" />
          </svg>
        </button>
      </Tooltip>
      <Tooltip
        placement="bottom"
        value={language.t(state.maximized ? "titlebar.window.restore" : "titlebar.window.maximize")}
        class="h-full shrink-0"
      >
        <button
          type="button"
          data-action="window-toggle-maximize"
          class={`${buttonClass} hover:bg-[#ffffff14]`}
          aria-label={language.t(state.maximized ? "titlebar.window.restore" : "titlebar.window.maximize")}
          onClick={() => run("window.toggleMaximize")}
        >
          <Show
            when={state.maximized}
            fallback={
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" stroke-width="1" fill="none" />
              </svg>
            }
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <rect x="0.5" y="2.5" width="7" height="7" stroke="currentColor" stroke-width="1" fill="none" />
              <path d="M2.5 2.5V0.5H9.5V7.5H7.5" stroke="currentColor" stroke-width="1" fill="none" />
            </svg>
          </Show>
        </button>
      </Tooltip>
      <Tooltip placement="bottom" value={language.t("titlebar.window.close")} class="h-full shrink-0">
        <button
          type="button"
          data-action="window-close"
          class={`${buttonClass} hover:bg-[#e81123] hover:text-white focus-visible:bg-[#e81123] focus-visible:text-white`}
          aria-label={language.t("titlebar.window.close")}
          onClick={() => run("window.close")}
        >
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5" stroke="currentColor" stroke-width="1.1" />
          </svg>
        </button>
      </Tooltip>
    </div>
  )
}

function ChannelIndicator(props: { horizontal?: boolean; sidebar?: boolean }) {
  const language = useLanguage()
  const platform = usePlatform()
  const host = useExtensionHost()
  const channel = import.meta.env.VITE_OPENCODE_CHANNEL

  if (!channel || channel === "prod") return null

  const label = () => language.t(`titlebar.channel.${channel}`)

  // An extension may turn the dev badge into a toggle (the debug bar does).
  const debug = () =>
    channel === "dev" || channel === "local"
      ? host.list(TitlebarItem).find((item) => item.placement === "channel")
      : undefined

  return (
    <Tooltip
      placement={props.sidebar ? "right" : "bottom"}
      value={label()}
      class={`shrink-0 [app-region:no-drag] ${props.sidebar ? "mb-4 ms-0.5 self-start" : ""} ${props.horizontal ? "me-1.5" : ""} ${props.horizontal && platform.platform === "web" ? "ps-2.5" : ""}`}
    >
      <Dynamic
        component={debug() ? "button" : "div"}
        type={debug() ? "button" : undefined}
        data-slot="channel-indicator"
        class="flex h-7 shrink-0 items-center rounded-[6px] [app-region:no-drag]"
        classList={{
          "w-6": props.sidebar,
          "w-5": !props.sidebar,
          "cursor-pointer hover:bg-v2-background-bg-layer-02 focus-visible:outline-none focus-visible:bg-v2-background-bg-layer-02":
            !!debug(),
        }}
        onClick={() => debug()?.run?.()}
        aria-label={debug()?.label}
        aria-pressed={debug()?.pressed}
      >
        <img
          src={channel === "beta" ? betaIcon : devIcon}
          alt={debug() ? "" : label()}
          class="shrink-0 rounded-[4px] shadow-[var(--v2-elevation-raised)]"
          classList={{ "size-6": props.sidebar, "size-5": !props.sidebar }}
          draggable={false}
        />
      </Dynamic>
    </Tooltip>
  )
}
