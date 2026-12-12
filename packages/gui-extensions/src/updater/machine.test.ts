import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import type { UpdaterState } from "./contract"
import { make, type Dependencies } from "./machine"

const scopes: Scope.Closeable[] = []

afterEach(async () => {
  await Promise.all(scopes.splice(0).map((scope) => Effect.runPromise(Scope.close(scope, Exit.void))))
})

// Drives the updater the way the app does: launch, let the background check download the complete installer, then
// install like the Update button. `calls` records the platform operations in order; `seen` records every state the
// updater published.
async function setup(input?: {
  currentVersion?: string
  ready?: { version: string }
  /** The release each platform check finds, in order; the last one repeats. "offline" fails the check. */
  checks?: readonly string[]
  stage?: () => Promise<void>
  install?: () => Promise<void>
  /** Runs before the platform answers the given 0-based check, so a test can hold one check in flight. */
  gate?: (check: number) => Promise<void>
  external?: boolean
  open?: () => Promise<void>
}) {
  const calls: string[] = []
  const seen: UpdaterState[] = []
  const store = { ready: input?.ready }
  const checks = input?.checks ?? ["2.0.0"]
  const cursor = { check: 0 }

  const dependencies: Dependencies = {
    currentVersion: input?.currentVersion ?? "1.0.0",
    platform: {
      checkForUpdate: Effect.tryPromise({
        try: async () => {
          calls.push("check")
          const index = cursor.check++
          await input?.gate?.(index)
          const version = checks[Math.min(index, checks.length - 1)] ?? "2.0.0"

          if (version === "offline") throw new Error("offline")

          return input?.external
            ? { mode: "external" as const, version, url: `https://files.test/${version}.dmg` }
            : { mode: "restart" as const, version }
        },
        catch: (error) => error,
      }),
      stageUpdate: Effect.tryPromise({
        try: async () => {
          calls.push("download")
          await input?.stage?.()
        },
        catch: (error) => error,
      }),
      installAndRestart: Effect.suspend(() => {
        calls.push("install")

        return Effect.tryPromise({
          try: () => input?.install?.() ?? new Promise<void>(() => {}),
          catch: (error) => error,
        })
      }),
      externalInstall: input?.external
        ? (url) =>
            Effect.tryPromise(async () => {
              calls.push(`external:${url}`)
              await input?.open?.()
            })
        : undefined,
    },
    restart: (handoff) =>
      Effect.suspend(() => {
        calls.push("prepare")

        return handoff
      }),
    persistence: {
      get: Effect.sync(() => store.ready),
      set: (value) =>
        Effect.sync(() => {
          store.ready = value
        }),
      clear: Effect.sync(() => {
        store.ready = undefined
      }),
    },
    changed: (state) => seen.push(state),
  }

  const scope = Scope.makeUnsafe()
  scopes.push(scope)
  const updater = await Effect.runPromise(make(dependencies).pipe(Scope.provide(scope)))

  return {
    calls,
    seen,
    getReady: () => store.ready,
    state: updater.state,
    start: () => Effect.runPromise(updater.started),
    startFork: () => Effect.runFork(updater.started),
    check: () => Effect.runPromise(updater.check),
    download: () => Effect.runPromise(updater.download),
    install: () => Effect.runPromise(updater.install),
    installFork: () => Effect.runFork(updater.install),
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

// Waits for background work to settle: a check started by `startFork` completes and forks its download in its own
// fiber, so the test polls instead of assuming the scheduler ran it in one tick.
async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return

    await tick()
  }

  throw new Error("condition was not met")
}

// Launches and waits for the background download the launch check starts, so assertions see the settled state.
async function launch(input?: Parameters<typeof setup>[0]) {
  const app = await setup(input)
  await app.start()
  await app.download()

  return app
}

describe("updater", () => {
  test("downloads a release found on launch in the background and stops at ready", async () => {
    const app = await launch()

    expect(app.calls).toEqual(["check", "download"])
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })
    expect(app.getReady()).toEqual({ version: "2.0.0" })
  })

  test("restores a persisted target on launch without downloading again", async () => {
    const app = await launch({ ready: { version: "2.0.0" }, checks: ["2.0.0"] })

    expect(app.calls).toEqual(["check"])
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })
    expect(app.getReady()).toEqual({ version: "2.0.0" })
  })

  test("reports up to date and clears the record once the update is installed", async () => {
    const app = await launch({ currentVersion: "2.0.0", ready: { version: "2.0.0" }, checks: ["2.0.0"] })

    expect(app.calls).toEqual(["check"])
    expect(app.state()).toEqual({ status: "up-to-date" })
    expect(app.getReady()).toBeUndefined()
  })

  test("downloads a newer release over a persisted older target", async () => {
    const app = await launch({ currentVersion: "2.0.0", ready: { version: "2.0.0" }, checks: ["3.0.0"] })

    expect(app.calls).toEqual(["check", "download"])
    expect(app.state()).toEqual({ status: "ready", version: "3.0.0" })
    expect(app.getReady()).toEqual({ version: "3.0.0" })
  })

  test("clears a staged release older than the installed app after a manual install", async () => {
    const app = await launch({ currentVersion: "3.0.0", ready: { version: "2.0.0" }, checks: ["3.0.0"] })

    expect(app.calls).toEqual(["check"])
    expect(app.state()).toEqual({ status: "up-to-date" })
    expect(app.getReady()).toBeUndefined()
  })

  test("clears a staged release when the feed reports the installed version", async () => {
    const app = await launch({ currentVersion: "3.0.0", ready: { version: "2.0.0" }, checks: ["2.0.0"] })

    expect(app.calls).toEqual(["check"])
    expect(app.state()).toEqual({ status: "up-to-date" })
    expect(app.getReady()).toBeUndefined()
  })

  test("ignores a feed that points below the installed app", async () => {
    const app = await launch({ currentVersion: "2.0.0", checks: ["1.0.0"] })

    expect(app.calls).toEqual(["check"])
    expect(app.state()).toEqual({ status: "up-to-date" })
    expect(app.getReady()).toBeUndefined()
  })

  test("keeps the staged update installable when the launch check fails", async () => {
    const app = await launch({ ready: { version: "2.0.0" }, checks: ["offline"] })

    expect(app.calls).toEqual(["check"])
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })
    expect(app.getReady()).toEqual({ version: "2.0.0" })
  })

  test("keeps a staged update when a later check finds the same version", async () => {
    const app = await launch({ ready: { version: "2.0.0" }, checks: ["2.0.0", "2.0.0"] })

    await app.check()

    expect(app.calls).toEqual(["check", "check"])
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })
  })

  test("clears a staged update when a later check finds only the installed version", async () => {
    const app = await launch({ ready: { version: "2.0.0" }, checks: ["2.0.0", "1.0.0"] })

    await app.check()

    expect(app.calls).toEqual(["check", "check"])
    expect(app.state()).toEqual({ status: "up-to-date" })
    expect(app.getReady()).toBeUndefined()
  })

  test("downloads a newer release found by a silent re-check", async () => {
    const app = await launch({ checks: ["2.0.0", "3.0.0"] })

    await app.check()
    await app.download()

    expect(app.calls).toEqual(["check", "download", "check", "download"])
    expect(app.state()).toEqual({ status: "ready", version: "3.0.0" })
    expect(app.getReady()).toEqual({ version: "3.0.0" })
  })

  test("offers an external installer without staging or preparing to restart", async () => {
    const app = await launch({ external: true })

    expect(app.calls).toEqual(["check"])
    expect(app.state()).toEqual({ status: "download-required", version: "2.0.0" })
    expect(app.getReady()).toBeUndefined()

    await app.install()
    expect(app.calls).toEqual(["check", "check", "external:https://files.test/2.0.0.dmg"])
    expect(app.state()).toEqual({ status: "download-required", version: "2.0.0" })
  })

  test("keeps an external installer available when a refresh fails", async () => {
    const app = await launch({ external: true, checks: ["2.0.0", "offline"] })

    await app.check()

    expect(app.calls).toEqual(["check", "check"])
    expect(app.state()).toEqual({ status: "download-required", version: "2.0.0" })
  })

  test("pressing download while the automatic download runs waits for it instead of downloading again", async () => {
    const staging = Promise.withResolvers<void>()
    const app = await setup({ stage: () => staging.promise })
    await app.start()

    const first = app.download()
    await tick()
    expect(app.state()).toEqual({ status: "downloading", version: "2.0.0" })

    const second = app.download()
    await tick()
    expect(app.calls).toEqual(["check", "download"])

    staging.resolve()
    await Promise.all([first, second])
    expect(app.calls).toEqual(["check", "download"])
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })
  })

  test("download after ready is a no-op", async () => {
    const app = await launch()

    expect(await app.download()).toEqual({ status: "ready", version: "2.0.0" })
    expect(app.calls).toEqual(["check", "download"])
  })

  test("a check while the download is in flight waits for it instead of downloading again", async () => {
    const staging = Promise.withResolvers<void>()
    const app = await setup({ stage: () => staging.promise })
    await app.start()

    const download = app.download()
    await tick()
    expect(app.state()).toEqual({ status: "downloading", version: "2.0.0" })

    const check = app.check()
    await tick()
    expect(app.calls).toEqual(["check", "download"])

    staging.resolve()
    await Promise.all([download, check])
    expect(app.calls).toEqual(["check", "download"])
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })
  })

  test("concurrent checks share one platform check and one download", async () => {
    const gate = Promise.withResolvers<void>()
    const app = await setup({ gate: () => gate.promise })

    const checks = Promise.all([app.check(), app.check(), app.check()])
    await tick()
    gate.resolve()
    await checks
    await app.download()

    expect(app.calls).toEqual(["check", "download"])
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })
  })

  test("a failed download reports an error and a later check downloads again", async () => {
    const attempts = { count: 0 }

    const app = await setup({
      stage: async () => {
        attempts.count++

        if (attempts.count === 1) throw new Error("download failed")
      },
    })

    await app.start()
    await app.download()
    expect(app.state()).toEqual({ status: "error", message: "download failed" })

    await app.check()
    await app.download()
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })
    expect(app.calls).toEqual(["check", "download", "check", "download"])
  })

  // After the download staged 2.0.0, a click installs it at once without another check or download; `then` is a
  // second action right after it.
  test.each([
    {
      name: "clicking install twice installs the staged version once",
      then: "install",
      calls: ["check", "download", "prepare", "install"],
    },
    {
      name: "ignores checks while an installation is in progress",
      then: "check",
      calls: ["check", "download", "prepare", "install"],
    },
    {
      name: "installs the staged release even when a newer one is published",
      checks: ["2.0.0", "3.0.0"],
      then: undefined,
      calls: ["check", "download", "prepare", "install"],
    },
  ])("$name", async (row) => {
    const app = await launch({ checks: row.checks })

    app.installFork()
    expect(app.state()).toEqual({ status: "installing", version: "2.0.0" })

    if (row.then === "install") app.installFork()

    if (row.then === "check") await app.check()
    await tick()

    expect(app.calls).toEqual([...row.calls])
    expect(app.state()).toEqual({ status: "installing", version: "2.0.0" })
  })

  test("waits for an in-flight launch check before installing a restored release", async () => {
    const gate = Promise.withResolvers<void>()
    const app = await setup({ ready: { version: "2.0.0" }, checks: ["2.0.0"], gate: () => gate.promise })

    app.startFork()
    await tick()
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })
    expect(app.calls).toEqual(["check"])

    app.installFork()
    await tick()
    expect(app.calls).toEqual(["check"])

    gate.resolve()
    await tick()
    expect(app.calls).toEqual(["check", "prepare", "install"])
    expect(app.state()).toEqual({ status: "installing", version: "2.0.0" })
  })

  test("keeps a newer launch release instead of installing the older staged one", async () => {
    const gate = Promise.withResolvers<void>()
    const app = await setup({ ready: { version: "2.0.0" }, checks: ["3.0.0"], gate: () => gate.promise })

    app.startFork()
    await tick()
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })

    app.installFork()
    await tick()
    expect(app.calls).toEqual(["check"])

    gate.resolve()
    await until(() => {
      const state = app.state()

      return state.status === "ready" && state.version === "3.0.0"
    })
    expect(app.calls).toEqual(["check", "download"])
    expect(app.state()).toEqual({ status: "ready", version: "3.0.0" })
  })

  test("opens an external installer once for concurrent clicks", async () => {
    const opened = Promise.withResolvers<void>()
    const app = await launch({ external: true, open: () => opened.promise })

    const clicks = Promise.all([app.install(), app.install()])
    await tick()

    expect(app.calls).toEqual(["check", "check", "external:https://files.test/2.0.0.dmg"])
    opened.resolve()
    await clicks
    expect(app.state()).toEqual({ status: "download-required", version: "2.0.0" })
  })

  test("returns to ready after a failed installation and allows a retry", async () => {
    const attempts = { count: 0 }

    const app = await launch({
      install() {
        attempts.count++

        if (attempts.count === 1) return Promise.reject(new Error("install failed"))

        return new Promise<void>(() => {})
      },
    })

    await expect(app.install()).rejects.toThrow("install failed")
    expect(app.state()).toEqual({ status: "ready", version: "2.0.0" })

    app.installFork()
    await tick()
    expect(attempts.count).toBe(2)
    expect(app.state()).toEqual({ status: "installing", version: "2.0.0" })
  })
})
