import { beforeAll, expect, mock, setSystemTime, test, vi } from "bun:test"
import { createEffect, createRoot, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import type { OpenCodeEvent } from "@elhadry/client/promise"
import type { ServerConnection } from "@/runtime/server/registry"
import { ServerScope } from "@/runtime/server/scope"
import type { Tab } from "@/shell/tabs/tabs"

// SAFETY: this is the key format `ServerConnection.key` produces for a local server.
const server = "local\nhttp://localhost:4096" as ServerConnection.Key

const session = { id: "session-1", title: "Test session", location: { directory: "/project" } }

const alerts: string[] = []

const toasts: Array<{
  title?: string
  description?: string
  variant?: string
  persistent?: boolean
  actions?: Array<{ label?: string; onClick: "dismiss" | (() => void) }>
}> = []

const opened: Array<{ via: "browser" | "external"; url: string }> = []

const soundIds: string[] = []

const reloginSelections: Array<string | undefined> = []

const dialogShows: Array<() => JSX.Element> = []

const platformState = { browserResult: true }

const settingsState = {
  agentEnabled: false,
  agent: "bip-bop-05",
  errorsEnabled: false,
  errors: "staplebops-04",
  agentNotifications: true,
  errorsNotifications: true,
}

const resetMocks = () => {
  alerts.length = 0
  toasts.length = 0
  opened.length = 0
  soundIds.length = 0
  reloginSelections.length = 0
  dialogShows.length = 0
  platformState.browserResult = true
  settingsState.agentEnabled = false
  settingsState.agent = "bip-bop-05"
  settingsState.errorsEnabled = false
  settingsState.errors = "staplebops-04"
  settingsState.agentNotifications = true
  settingsState.errorsNotifications = true
}

const tabs = { store: new Array<Tab>() }

let createServerNotificationState: typeof import("@/shell/notifications/notification").createServerNotificationState

// Each test fakes only the parts of the SDK, data store and coordinator that the notification state reads.
const createState = (input: { sdk: object; data: object; coordinator: object }) =>
  // SAFETY: the fakes cover every member the notification state reaches in that test.
  createServerNotificationState({ key: server, ...input } as never)

beforeAll(async () => {
  // Fakes replace only the hooks this test controls. Spreading the real module keeps every other export, such as
  // projectSettingsKey, for the modules the notification state imports.
  const real = {
    platform: await import("@/runtime/platform/platform"),
    settings: await import("@/settings/model"),
    language: await import("@/runtime/i18n/language"),
    tabs: await import("@/shell/tabs/tabs"),
    dialog: await import("@elhadry/ui/context/dialog"),
    toast: await import("@/shell/notifications/toast"),
    sound: await import("@/shell/notifications/sound"),
  }

  mock.module("@/runtime/platform/platform", () => ({
    ...real.platform,
    usePlatform: () => ({
      platform: "web",
      notify: async (title: string) => {
        alerts.push(title)
      },
      openExternal: (url: string) => {
        opened.push({ via: "external", url })
      },
      openBrowser: async (url: string) => {
        opened.push({ via: "browser", url })

        return platformState.browserResult
      },
    }),
  }))
  mock.module("@/settings/model", () => ({
    ...real.settings,
    useSettings: () => ({
      sounds: {
        agentEnabled: () => settingsState.agentEnabled,
        agent: () => settingsState.agent,
        errorsEnabled: () => settingsState.errorsEnabled,
        errors: () => settingsState.errors,
      },
      notifications: {
        agent: () => settingsState.agentNotifications,
        errors: () => settingsState.errorsNotifications,
      },
    }),
  }))
  mock.module("@/runtime/i18n/language", () => ({
    ...real.language,
    useLanguage: () => ({ t: (key: string) => key }),
  }))
  mock.module("@/shell/tabs/tabs", () => ({ ...real.tabs, useTabs: () => tabs }))
  mock.module("@elhadry/ui/context/dialog", () => ({
    ...real.dialog,
    useDialog: () => ({
      active: undefined,
      show: (element: () => JSX.Element) => {
        dialogShows.push(element)
      },
      push: () => {},
      close: () => {},
    }),
  }))
  mock.module("@/shell/notifications/toast", () => ({
    ...real.toast,
    showToast: (options: (typeof toasts)[number]) => {
      toasts.push(options)
    },
  }))
  mock.module("@/shell/notifications/sound", () => ({
    ...real.sound,
    playSoundById: (id: string) => {
      soundIds.push(id)
    },
  }))
  mock.module("@/providers/connect/dialog", () => ({
    useProviderConnectController: () => ({
      selected: () => undefined,
      select: (provider?: string) => {
        reloginSelections.push(provider)
      },
      reset() {},
    }),
    DialogConnectProvider: () => null,
  }))
  createServerNotificationState = (await import("@/shell/notifications/notification")).createServerNotificationState
})

test.each([
  ["session.execution.succeeded", "notification.session.responseReady.title"],
  ["session.execution.failed", "notification.session.error.title"],
] as const)("system alert for %s requires an open session tab", async (type, title) => {
  alerts.length = 0
  tabs.store = [{ type: "session", server, sessionId: "another-session" }]
  const listeners = new Array<(event: OpenCodeEvent) => void>()

  const emit = (id: string) =>
    listeners.forEach((listener) =>
      // SAFETY: the notification state reads only the type, id and session of execution events.
      listener({ type, id, data: { sessionID: session.id, error: { type: "api", message: "failed" } } } as never),
    )

  const dispose = createRoot((dispose) => {
    createState({
      sdk: {
        scope: ServerScope.local,
        event: {
          listen: (listener: (event: OpenCodeEvent) => void) => {
            listeners.push(listener)

            return () => {}
          },
        },
      },
      data: { session: { get: () => session } },
      coordinator: { system: async (_id: string, fn: () => Promise<void>) => fn() },
    })

    return dispose
  })

  emit("event-1")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(alerts).toEqual([])

  tabs.store = [{ type: "session", server, sessionId: session.id }]
  emit("event-2")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(alerts).toEqual([title])
  dispose()
})

function failureHarness() {
  const listeners = new Array<(event: OpenCodeEvent) => void>()
  const soundRuns: string[] = []
  const systemRuns: string[] = []

  const dispose = createRoot((dispose) => {
    createState({
      sdk: {
        scope: ServerScope.local,
        event: {
          listen: (listener: (event: OpenCodeEvent) => void) => {
            listeners.push(listener)

            return () => {}
          },
        },
      },
      data: { session: { get: () => session } },
      coordinator: {
        sound: async (id: string, fn: () => Promise<void>) => {
          soundRuns.push(id)
          await fn()
        },
        system: async (id: string, fn: () => Promise<void>) => {
          systemRuns.push(id)
          await fn()
        },
      },
    })

    return dispose
  })

  return {
    soundRuns,
    systemRuns,
    emit(id: string, message: string) {
      listeners.forEach((listener) =>
        // SAFETY: the notification state reads only the type, id and session of execution events.
        listener({
          type: "session.execution.failed",
          id,
          data: { sessionID: session.id, error: { type: "api", message } },
        } as never),
      )
    },
    dispose,
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test("captcha failures play the finish sound, show a notice and open the manual browser", async () => {
  resetMocks()
  settingsState.agentEnabled = true
  settingsState.agent = "yup-01"
  tabs.store = []
  const harness = failureHarness()

  harness.emit("event-captcha", "DEEPSEEK_CAPTCHA_REQUIRED: verification required")
  await settle()

  expect(toasts).toHaveLength(1)
  expect(toasts[0]).toMatchObject({
    title: "deepseek.captcha.title",
    description: "deepseek.captcha.description",
    variant: "error",
    persistent: true,
  })
  expect(toasts[0].actions?.map((action) => action.label)).toEqual([
    "deepseek.captcha.openBrowser",
    "common.dismiss",
  ])
  expect(harness.soundRuns).toEqual([`${server}\0event-captcha`])
  expect(soundIds).toEqual(["yup-01"])
  expect(harness.systemRuns).toEqual([])
  expect(alerts).toEqual([])

  const action = toasts[0].actions?.find((entry) => entry.label === "deepseek.captcha.openBrowser")

  if (!action || action.onClick === "dismiss") throw new Error("missing browser action")
  action.onClick()
  await settle()
  expect(opened).toEqual([{ via: "browser", url: "https://chat.deepseek.com" }])
  harness.dispose()
})

test("captcha failures stay silent when the finish sound is disabled and fall back to the external browser", async () => {
  resetMocks()
  platformState.browserResult = false
  tabs.store = []
  const harness = failureHarness()

  harness.emit("event-captcha-2", "DEEPSEEK_CAPTCHA_REQUIRED")
  await settle()

  expect(harness.soundRuns).toEqual([])
  expect(soundIds).toEqual([])
  expect(alerts).toEqual([])

  const action = toasts[0].actions?.find((entry) => entry.label === "deepseek.captcha.openBrowser")

  if (!action || action.onClick === "dismiss") throw new Error("missing browser action")
  action.onClick()
  await settle()
  expect(opened).toEqual([
    { via: "browser", url: "https://chat.deepseek.com" },
    { via: "external", url: "https://chat.deepseek.com" },
  ])
  harness.dispose()
})

test("login failures show a persistent relogin notice that opens the DeepSeek Account connection dialog", async () => {
  resetMocks()
  tabs.store = []
  const harness = failureHarness()

  harness.emit("event-login", "DEEPSEEK_LOGIN_REQUIRED: token expired")
  await settle()

  expect(toasts).toHaveLength(1)
  expect(toasts[0]).toMatchObject({
    title: "deepseek.login.title",
    description: "deepseek.login.description",
    variant: "error",
    persistent: true,
  })
  expect(toasts[0].actions?.map((action) => action.label)).toEqual(["deepseek.login.relogin", "common.dismiss"])
  expect(harness.soundRuns).toEqual([])
  expect(harness.systemRuns).toEqual([])
  expect(alerts).toEqual([])

  const action = toasts[0].actions?.find((entry) => entry.label === "deepseek.login.relogin")

  if (!action || action.onClick === "dismiss") throw new Error("missing relogin action")
  action.onClick()
  await settle()
  await settle()
  expect(reloginSelections).toEqual(["deepseek-account"])
  expect(dialogShows).toHaveLength(1)
  harness.dispose()
})

test("unread state and viewing follow the server's idle and viewed watermarks", async () => {
  const views: { sessionID: string; idle: number }[] = []
  const failures = { remaining: 1 }

  type Info = {
    id: string
    parentID?: string
    time: { idle?: number; viewed?: number; archived?: number }
    location: { directory: string }
  }

  const [store, setStore] = createStore<{ viewing?: string; sessions: Record<string, Info> }>({
    sessions: {
      root: { id: "root", time: { idle: 2, viewed: 1 }, location: { directory: "/project" } },
      child: { id: "child", parentID: "root", time: { idle: 5 }, location: { directory: "/project" } },
      read: { id: "read", time: { idle: 3, viewed: 3 }, location: { directory: "/project" } },
      archived: { id: "archived", time: { idle: 4, archived: 1 }, location: { directory: "/project" } },
      other: { id: "other", time: { idle: 4 }, location: { directory: "/other" } },
    },
  })

  const dispose = createRoot((dispose) => {
    const state = createState({
      sdk: {
        scope: ServerScope.local,
        event: { listen: () => () => {} },
        api: {
          session: {
            view: async (input: { sessionID: string; idle: number }) => {
              views.push(input)

              if (failures.remaining-- > 0) throw new Error("offline")
            },
          },
        },
      },
      data: {
        session: {
          get: (id: string) => store.sessions[id],
          root: (id: string) => store.sessions[id]?.parentID ?? id,
          list: () => Object.values(store.sessions),
        },
      },
      coordinator: {},
    })

    // Mirrors the session route, which re-runs markViewed whenever what it reads changes.
    createEffect(() => {
      if (store.viewing) state.session.markViewed(store.viewing)
    })

    return { dispose, state }
  })

  const state = dispose.state

  // Unread reads the root session; children and archived sessions never mark a project unread.
  expect(["root", "child", "read", "other"].map((id) => state.session.unread(id))).toEqual([true, true, false, true])
  expect(state.project.hasUnread("/project")).toBe(true)

  // Viewing a child acknowledges its root's idle watermark; a failed report retries after a backoff.
  setStore("viewing", "child")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(views).toEqual([{ sessionID: "root", idle: 2 }])
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(views).toEqual([
    { sessionID: "root", idle: 2 },
    { sessionID: "root", idle: 2 },
  ])

  setStore("sessions", "root", "time", "viewed", 2)
  expect(state.session.unread("root")).toBe(false)
  expect(state.project.hasUnread("/project")).toBe(false)

  // A newer turn while the session stays open makes it unread and reports the new watermark once.
  setStore("sessions", "root", "time", "idle", 6)
  expect(state.session.unread("root")).toBe(true)
  state.project.markViewed("/project")
  state.project.markViewed("/other")
  expect(views.slice(2)).toEqual([
    { sessionID: "root", idle: 6 },
    { sessionID: "other", idle: 4 },
  ])
  dispose.dispose()
})

test("unread state honours the old local list until its viewed state is carried to the server, then deletes it", async () => {
  const key = "elhadry.global.dat:notification"
  const lists: unknown[] = []
  const views: { sessionID: string; idle: number }[] = []
  const failures = { remaining: 1 }

  // The old list was found at time 10: sessions that went idle by then were read here unless the list says otherwise.
  vi.useFakeTimers()
  setSystemTime(new Date(10))
  localStorage.setItem(
    key,
    JSON.stringify({
      list: [
        { type: "turn-complete", time: 1, viewed: true, session: "read-here" },
        { type: "turn-complete", time: 2, viewed: false, session: "unread-here" },
      ],
    }),
  )

  const sessions = [
    { id: "read-here", time: { idle: 5 } },
    { id: "unread-here", time: { idle: 6 } },
    { id: "viewed", time: { idle: 4, viewed: 4 } },
    { id: "untracked", time: { idle: 7, viewed: 3 } },
    { id: "new", time: { idle: 20 } },
    { id: "never-ran", time: {} },
  ]

  const start = () =>
    createRoot((dispose) => ({
      dispose,
      state: createState({
        sdk: {
          scope: ServerScope.local,
          connection: { status: () => "connected" },
          event: { listen: () => () => {} },
          api: {
            session: {
              list: async (input: { cursor?: string }) => {
                lists.push(input)

                return input.cursor
                  ? { data: sessions.slice(3), cursor: {} }
                  : { data: sessions.slice(0, 3), cursor: { next: "second" } }
              },
              view: async (input: { sessionID: string; idle: number }) => {
                views.push(input)

                if (failures.remaining-- > 0) throw new Error("offline")
              },
            },
          },
        },
        data: { session: { get: () => undefined, root: (id: string) => id } },
        coordinator: {},
      }),
    }))

  // Sessions come from fetched snapshots here, like home rows for sessions that aren't loaded.
  const unread = (state: ReturnType<typeof start>["state"]) =>
    sessions.flatMap((session) =>
      // SAFETY: the snapshots carry the id and time fields unread state reads.
      state.session.unread(session.id, session as never) ? [session.id] : [],
    )

  // Advances fake time, then lets the mocked requests it started settle.
  const advance = async (ms: number) => {
    vi.advanceTimersByTime(ms)

    for (const _ of Array.from({ length: 50 })) await Promise.resolve()
  }

  const first = start()
  // Until the stored list is read, nothing it had read can flash unread.
  expect(unread(first.state)).toEqual([])
  await advance(0)

  // Nothing read here lights up, while a session that went idle after the list was found is new.
  expect(unread(first.state)).toEqual(["unread-here", "new"])

  // The carry-over waits for startup to settle, then a failed report keeps the list for the next connection.
  await advance(4_999)
  expect(lists).toEqual([])
  await advance(1)
  expect(views).toEqual([{ sessionID: "read-here", idle: 5 }])
  expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({ started: 10 })
  first.dispose()

  // A later start keeps the first start's cutoff, reports every page, then deletes the list without anything flashing.
  setSystemTime(new Date(100))
  lists.length = 0
  views.length = 0
  const second = start()
  await advance(0)
  expect(unread(second.state)).toEqual(["unread-here", "new"])
  await advance(5_000)
  expect(lists).toEqual([
    { limit: 200, order: "desc", parentID: null },
    { limit: 200, order: "desc", parentID: null, cursor: "second" },
  ])
  expect(views).toEqual([
    { sessionID: "read-here", idle: 5 },
    { sessionID: "untracked", idle: 7 },
  ])
  expect(localStorage.getItem(key)).toBeNull()
  expect(unread(second.state)).toEqual(["unread-here", "new"])
  second.dispose()

  // Without the old list, later starts never touch the server's viewed state.
  const third = start()
  await advance(5_000)
  expect(lists).toHaveLength(2)
  expect(views).toHaveLength(2)
  third.dispose()
  vi.useRealTimers()
  setSystemTime()
})
