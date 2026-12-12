import { Deferred, Effect, Exit, Fiber, Match } from "effect"
import type { UpdaterState } from "./contract"
import { isNewerVersion } from "./version"

export type UpdateTarget =
  | { readonly mode: "restart"; readonly version: string }
  | { readonly mode: "external"; readonly version: string; readonly url: string }

export type Platform = {
  readonly checkForUpdate: Effect.Effect<UpdateTarget | undefined, unknown>
  readonly stageUpdate: Effect.Effect<unknown, unknown>
  /** Starts quitAndInstall; succeeds once the app begins quitting for the update. */
  readonly installAndRestart: Effect.Effect<void, unknown>
  readonly externalInstall?: (url: string) => Effect.Effect<void, unknown>
}

export type Dependencies = {
  readonly currentVersion: string
  readonly platform?: Platform
  /** Prepares the app to quit, then runs the handoff; resets the quitting state if the handoff fails. */
  readonly restart: (handoff: Effect.Effect<void, unknown>) => Effect.Effect<void, unknown>
  readonly persistence: {
    readonly get: Effect.Effect<{ version: string } | undefined, unknown>
    readonly set: (value: { version: string }) => Effect.Effect<void, unknown>
    readonly clear: Effect.Effect<void, unknown>
  }
  readonly changed: (state: UpdaterState) => void
}

/** The update state machine. Fibers it forks belong to the caller's scope. */
export const make = Effect.fn("Updater.make")(function* (dependencies: Dependencies) {
  const runFork = Effect.runForkWith(yield* Effect.context())
  const scope = yield* Effect.scope
  let state: UpdaterState = dependencies.platform ? { status: "idle" } : { status: "disabled" }
  let pending: Deferred.Deferred<UpdaterState> | undefined
  let installing: Deferred.Deferred<void, unknown> | undefined

  const transition = (next: UpdaterState) => {
    runFork(Effect.logInfo("updater state changed", { from: state.status, to: next.status }))
    state = next
    dependencies.changed(state)

    return state
  }

  // Only a release above the installed version is ever offered, downloaded, restored, or installed. This keeps a
  // persisted staged release and a feed that points at the installed or an older version from leaving a stale Update
  // button after the user installs manually.
  const isNewerThanInstalled = (version: string) => isNewerVersion(version, dependencies.currentVersion)

  let target: UpdateTarget | undefined

  // Every release downloads as one complete installer. A differential download patches the installer cached from an
  // earlier release, and a missing or stale base either fails its checksum or stalls the transfer; the full installer
  // is self-contained. The download runs silently: no progress is published while it transfers.
  const stage = (platform: Platform, version: string) =>
    Effect.gen(function* () {
      yield* platform.stageUpdate
      yield* dependencies.persistence.set({ version })
    })

  // A check reports the release it found, and the full installer then downloads in the background so the user only
  // has to press Update once it is ready.
  const findUpdate = (platform: Platform, options: { silent?: boolean } = {}) =>
    Effect.gen(function* () {
      if (!options.silent) yield* Effect.sync(() => transition({ status: "checking" }))
      const next = yield* platform.checkForUpdate

      // An install that started while this check was in flight owns the state now.
      if (installing) return state

      if (!next || !isNewerThanInstalled(next.version)) {
        yield* dependencies.persistence.clear

        return transition({ status: "up-to-date" })
      }

      target = next

      if (next.mode === "external") {
        yield* dependencies.persistence.clear

        return transition({ status: "download-required", version: next.version })
      }

      // A silent refresh exits without publishing the same offer again, so idle re-checks cost no renderer traffic.
      if (options.silent && state.status === "available" && state.version === next.version) return state

      return transition({ status: "available", version: next.version })
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          if (installing) return state

          return transition({ status: "error", message: error instanceof Error ? error.message : String(error) })
        }),
      ),
    )

  const refreshStaged = (platform: Platform, staged: string) =>
    Effect.gen(function* () {
      const next = yield* platform.checkForUpdate

      // A handoff that already began owns the state. An install click still waiting on this check does not: publishing
      // the newer offer lets the click stand down rather than adopt the newer feed with the older cached installer.
      if (state.status === "installing") return state

      // The feed answers with no update, or with the installed version: a staged release can no longer be shown as
      // installable after the app was updated outside the updater.
      if (!next || !isNewerThanInstalled(next.version)) {
        yield* dependencies.persistence.clear
        target = undefined

        return transition({ status: "up-to-date" })
      }

      target = next

      if (next.mode === "external") {
        yield* dependencies.persistence.clear

        return transition({ status: "download-required", version: next.version })
      }

      // The staged release is still the newest one the feed publishes, so it stays ready to install. A release above
      // it downloads in the background instead.
      if (!isNewerVersion(next.version, staged)) return state

      return transition({ status: "available", version: next.version })
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          runFork(
            Effect.logWarning("updater refresh failed, keeping staged update", {
              staged,
              message: error instanceof Error ? error.message : String(error),
            }),
          )

          return state
        }),
      ),
    )

  const refreshExternal = (platform: Platform) =>
    Effect.gen(function* () {
      const next = yield* platform.checkForUpdate

      if (installing) return state

      if (!next || next.mode !== "external") return state
      target = next

      if (state.status === "download-required" && state.version === next.version) return state

      return transition({ status: "download-required", version: next.version })
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          runFork(
            Effect.logWarning("external updater refresh failed, keeping download available", {
              message: error instanceof Error ? error.message : String(error),
            }),
          )

          return state
        }),
      ),
    )

  const transfer = (platform: Platform, version: string, deferred: Deferred.Deferred<UpdaterState>) =>
    Effect.gen(function* () {
      transition({ status: "downloading", version })
      yield* stage(platform, version)

      return transition({ status: installing ? "installing" : "ready", version })
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() =>
          transition({ status: "error", message: error instanceof Error ? error.message : String(error) }),
        ),
      ),
      Effect.tap((result) => Deferred.succeed(deferred, result)),
      Effect.ensuring(Effect.sync(() => (pending = undefined))),
    )

  const download = Effect.suspend(() => {
    const platform = dependencies.platform

    if (!platform) return Effect.fail(new Error("Updates are unavailable"))

    // A download already running (started by the check) owns the state; waiting callers share its result.
    if (pending) return Deferred.await(pending)

    if (state.status !== "available") return Effect.succeed(state)

    const version = state.version

    if (!isNewerThanInstalled(version)) {
      target = undefined

      return dependencies.persistence.clear.pipe(
        Effect.andThen(Effect.sync(() => transition({ status: "up-to-date" }))),
      )
    }

    const deferred = Deferred.makeUnsafe<UpdaterState>()
    pending = deferred

    return transfer(platform, version, deferred)
  })

  // Checks never leave a release waiting for a download click: the complete installer starts in the background and
  // stops at ready, where the app offers the Update button. Claiming `pending` before forking makes a click that lands
  // in the same tick join the automatic transfer instead of starting a second one.
  const autoDownload = Effect.suspend(() => {
    const platform = dependencies.platform

    if (!platform || pending || state.status !== "available") return Effect.void

    const version = state.version
    const deferred = Deferred.makeUnsafe<UpdaterState>()
    pending = deferred

    // Start the transfer before the check returns, so the state is already downloading when the caller sees it and a
    // click in the same tick joins this transfer instead of finding a release with no download behind it.
    return transfer(platform, version, deferred).pipe(
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.asVoid,
    )
  })

  const check = Effect.suspend(() => {
    const platform = dependencies.platform

    if (!platform || state.status === "installing") return Effect.succeed(state)

    if (pending) return Deferred.await(pending)
    const deferred = Deferred.makeUnsafe<UpdaterState>()
    pending = deferred

    const update = Match.value(state).pipe(
      Match.when({ status: "ready" }, (staged) => refreshStaged(platform, staged.version)),
      Match.when({ status: "download-required" }, () => refreshExternal(platform)),
      Match.orElse(() => findUpdate(platform, { silent: state.status === "available" })),
    )

    return update.pipe(
      Effect.tap((result) => Deferred.succeed(deferred, result)),
      Effect.ensuring(Effect.sync(() => (pending = undefined))),
      Effect.tap(() => autoDownload),
    )
  })

  const install = Effect.suspend(() => {
    if (installing) return Deferred.await(installing)
    const platform = dependencies.platform

    if (!platform) return Effect.fail(new Error("Update is not ready to install"))

    if (state.status === "download-required") {
      const staged = state.version
      const deferred = Deferred.makeUnsafe<void, unknown>()
      installing = deferred

      return Effect.gen(function* () {
        yield* pending ? Deferred.await(pending) : refreshExternal(platform)

        if (!target || target.mode !== "external" || !platform.externalInstall)
          return yield* Effect.fail(new Error("External installer is unavailable"))
        transition({ status: "installing", version: target.version })

        return yield* platform.externalInstall(target.url)
      }).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Deferred.done(deferred, exit).pipe(
            Effect.andThen(
              Effect.sync(() => {
                installing = undefined

                if (state.status === "installing")
                  transition({ status: "download-required", version: target?.version ?? staged })
              }),
            ),
            Effect.andThen(Deferred.await(deferred)),
          ),
        ),
      )
    }

    if (state.status !== "ready") return Effect.fail(new Error("Update is not ready to install"))
    const staged = state.version

    // The installed app moved to this version or beyond since the installer was staged, for example after a manual
    // install. Drop the stale offer instead of handing the old installer to electron-updater.
    if (!isNewerThanInstalled(staged)) {
      target = undefined

      return dependencies.persistence.clear.pipe(
        Effect.andThen(Effect.sync(() => transition({ status: "up-to-date" }))),
        Effect.asVoid,
      )
    }

    const deferred = Deferred.makeUnsafe<void, unknown>()
    installing = deferred

    return Effect.gen(function* () {
      // A launch check is still running after a restart restored the staged release. electron-updater needs that
      // check's feed data to adopt the cached installer, so wait for it before handing off.
      if (pending) yield* Deferred.await(pending)

      // The check offered a newer release while the click waited. That offer owns the screen now: adopting the older
      // cached installer against the newer feed would discard it and download the newer one without progress here.
      if (state.status !== "ready" || state.version !== staged) return

      transition({ status: "installing", version: staged })
      // The staged installer is already in the updater cache. Install it directly instead of re-checking or
      // re-staging, which is what left the button on "installing" while another download ran.
      yield* dependencies.persistence.clear
      yield* dependencies.restart(platform.installAndRestart)

      // The app is quitting into the installer.
      return yield* Effect.never
    }).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        Deferred.done(deferred, exit).pipe(
          Effect.andThen(
            Effect.sync(() => {
              installing = undefined

              if (Exit.isFailure(exit) && state.status === "installing") {
                transition({ status: "ready", version: state.version })
              }
            }),
          ),
          Effect.andThen(Deferred.await(deferred)),
        ),
      ),
    )
  })

  const start = Effect.gen(function* () {
    const ready = yield* dependencies.persistence.get
    // A staged release is only meaningful while it is above the installed app. Installing the same or a newer version
    // manually leaves the old record behind; clear it instead of restoring an install button that can only fail.
    const staged = ready && isNewerThanInstalled(ready.version) ? ready.version : undefined

    if (ready && !staged) yield* dependencies.persistence.clear

    // A staged release survives a restart, and its installer is still in the updater cache. Restore it as ready
    // without downloading again, then let the check only offer a newer release.
    if (staged) {
      target = { mode: "restart", version: staged }
      transition({ status: "ready", version: staged })
    }

    yield* check
  })

  // Checks run on launch and every 30 minutes; any release they find downloads in the background.
  const starting = yield* start.pipe(Effect.forkScoped)
  yield* Effect.gen(function* () {
    yield* Effect.sleep("30 minutes")
    yield* check
  }).pipe(Effect.forever, Effect.forkScoped)

  return {
    check,
    download,
    install,
    state: () => state,
    started: Fiber.join(starting).pipe(Effect.orDie),
  }
})
