import { createSignal, onCleanup, Show, type JSX } from "solid-js"
import { Portal } from "solid-js/web"
import { Icon } from "@elhadry/ui/icon"
import { showToast } from "@elhadry/ui/toast"
import { useExtension, type MountedSession, type SessionScreen } from "../sdk"

type CreateMode = "menu" | "file" | "folder"

type CreateMenuState = {
  x: number
  y: number
  directory: string
  mode: CreateMode
}

type CreatePoint = {
  x: number
  y: number
  directory?: string
}

const MENU_WIDTH = 248

const MENU_HEIGHT = 148

const FORM_HEIGHT = 132

const EDGE = 8

/**
 * Owns the "new file / new folder" menu and inline form for a session's workspace.
 * Right-clicking a blank tree area opens the two-item menu; toolbar buttons open the form near their anchor.
 */
export function createFileCreator(props: { session: MountedSession; screen: SessionScreen }) {
  const ctx = useExtension()
  const [menu, setMenu] = createSignal<CreateMenuState>()
  const [name, setName] = createSignal("")
  const [error, setError] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)

  const close = () => {
    if (busy()) return
    setMenu(undefined)
    setName("")
    setError(undefined)
  }

  const focusInput = (element: HTMLInputElement) => {
    queueMicrotask(() => {
      if (menu()?.mode === "file" || menu()?.mode === "folder") {
        element.focus()
        element.select()
      }
    })
  }

  const folderLabel = (directory: string, root: string) => {
    const relative = directory.replaceAll("\\", "/").split("/").filter(Boolean)

    if (relative.length > 0) return relative[relative.length - 1] ?? directory
    const parts = root.split(/[\\/]/).filter(Boolean)

    return parts[parts.length - 1] ?? root
  }

  const setMode = (mode: "file" | "folder") => {
    const state = menu()

    if (!state) return
    setName("")
    setError(undefined)
    setBusy(false)
    setMenu({ ...state, mode })
  }

  const submit = async () => {
    const state = menu()

    if (!state || state.mode === "menu" || busy()) return
    const value = name().trim()

    if (!value) {
      setError(ctx.t("sidebar.context.nameRequired"))

      return
    }

    if (value === "." || value === ".." || /[\\/\u0000]/.test(value)) {
      setError(ctx.t("sidebar.context.createFailed"))

      return
    }

    const server = ctx.servers.get(props.session.server.id)

    if (!server) {
      setError(ctx.t("sidebar.context.createFailed"))
      showToast({ variant: "error", title: ctx.t("sidebar.context.createFailed") })

      return
    }

    const directory = props.screen.file.root
    const parent = state.directory
    const base = parent.replaceAll("\\", "/").replace(/\/+$/, "")
    const path = base ? `${base}/${value}` : value
    setBusy(true)
    setError(undefined)

    try {
      const entries = await server.client.file.list({
        location: { directory },
        path: parent || undefined,
      })

      const normalized = (input: string) => input.replaceAll("\\", "/").replace(/\/+$/, "")

      if (entries.data.some((entry) => normalized(entry.path) === normalized(path))) {
        setBusy(false)
        setError(ctx.t("sidebar.context.nameExists"))

        return
      }

      if (state.mode === "file") {
        await server.client.experimental.file.write({
          location: { directory },
          path,
          payload: new Uint8Array(0),
        })
      } else {
        await server.client.experimental.file.mkdir({
          location: { directory },
          path,
        })
      }

      props.screen.file.tree.expand(parent)
      await props.screen.file.tree.sync(parent, { force: true })
      setBusy(false)
      setMenu(undefined)
      setName("")
      setError(undefined)
    } catch (cause) {
      setBusy(false)
      setError(ctx.t("sidebar.context.createFailed"))
      showToast({
        variant: "error",
        title: ctx.t("sidebar.context.createFailed"),
        description: cause instanceof Error ? cause.message : undefined,
      })
    }
  }

  const open = (mode: CreateMode, point: CreatePoint) => {
    setName("")
    setError(undefined)
    setBusy(false)
    setMenu({
      x: Math.max(EDGE, Math.min(point.x, window.innerWidth - MENU_WIDTH - EDGE)),
      y: Math.max(EDGE, Math.min(point.y, window.innerHeight - MENU_HEIGHT - EDGE)),
      directory: point.directory ?? "",
      mode,
    })
  }

  const openNear = (mode: "file" | "folder", anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect()
    const below = rect.bottom + 6
    const y = below + FORM_HEIGHT > window.innerHeight - EDGE ? Math.max(EDGE, rect.top - FORM_HEIGHT - 6) : below

    open(mode, { x: rect.right - MENU_WIDTH, y, directory: "" })
  }

  const contextMenu = (event: MouseEvent) => {
    const target = event.target

    if (!(target instanceof Element)) return

    if (target.closest("[data-file-create-menu]")) return

    if (target.closest("[data-filetree-row], button, input, textarea, select, a, [role='menuitem']")) return
    const server = ctx.servers.get(props.session.server.id)

    if (!server || !server.connected) return
    const frame = target.closest<HTMLElement>("[data-filetree-path]")
    const directory = frame?.dataset.filetreePath ?? ""
    event.preventDefault()
    open("menu", { x: event.clientX, y: event.clientY, directory })
  }

  const onPointerDown = (event: PointerEvent) => {
    if (!menu()) return
    const target = event.target

    if (target instanceof Element && target.closest("[data-file-create-menu]")) return
    close()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && menu()) close()
  }

  const onDismiss = () => close()

  const onScroll = (event: Event) => {
    const target = event.target

    if (target instanceof Element && target.closest("[data-file-create-menu]")) return
    close()
  }

  document.addEventListener("pointerdown", onPointerDown, true)
  document.addEventListener("keydown", onKeyDown)
  document.addEventListener("scroll", onScroll, true)
  window.addEventListener("resize", onDismiss)
  window.addEventListener("blur", onDismiss)
  onCleanup(() => {
    document.removeEventListener("pointerdown", onPointerDown, true)
    document.removeEventListener("keydown", onKeyDown)
    document.removeEventListener("scroll", onScroll, true)
    window.removeEventListener("resize", onDismiss)
    window.removeEventListener("blur", onDismiss)
  })

  const view = () => (
    <Portal>
      <Show when={menu()}>
        {(state) => (
          <div
            data-file-create-menu
            role={state().mode === "menu" ? "menu" : "dialog"}
            aria-label={ctx.t(state().mode === "folder" ? "sidebar.context.newFolder" : "sidebar.context.newFile")}
            style={{ left: `${state().x}px`, top: `${state().y}px` }}
            onContextMenu={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return

              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-slot="file-create-item"]'),
              )

              if (items.length === 0) return
              const active = document.activeElement
              const index = items.findIndex((item) => item === active)

              const next =
                event.key === "ArrowDown" ? (index + 1) % items.length : (index - 1 + items.length) % items.length

              items[next]?.focus()
              event.preventDefault()
            }}
          >
            <Show
              when={state().mode === "menu"}
              fallback={
                <form
                  data-slot="file-create-form"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void submit()
                  }}
                >
                  <span data-slot="file-create-label">
                    <Icon name={state().mode === "file" ? "plus" : "folder-add-left"} size="small" />
                    {state().mode === "file"
                      ? ctx.t("sidebar.context.newFile")
                      : ctx.t("sidebar.context.newFolder")}
                  </span>
                  <div data-slot="file-create-input-row">
                    <input
                      data-slot="file-create-input"
                      type="text"
                      autocomplete="off"
                      spellcheck={false}
                      dir="auto"
                      placeholder={
                        state().mode === "file"
                          ? ctx.t("sidebar.context.fileName")
                          : ctx.t("sidebar.context.folderName")
                      }
                      aria-label={
                        state().mode === "file"
                          ? ctx.t("sidebar.context.fileName")
                          : ctx.t("sidebar.context.folderName")
                      }
                      aria-invalid={error() ? "true" : undefined}
                      value={name()}
                      disabled={busy()}
                      ref={focusInput}
                      onInput={(event) => {
                        setName(event.currentTarget.value)

                        if (error()) setError(undefined)
                      }}
                    />
                    <button type="submit" data-slot="file-create-submit" disabled={busy()}>
                      {ctx.t("sidebar.context.create")}
                    </button>
                  </div>
                  <Show when={error()}>
                    {(message) => (
                      <div data-slot="file-create-error" role="alert">
                        {message()}
                      </div>
                    )}
                  </Show>
                </form>
              }
            >
              <div data-slot="file-create-heading">
                <span data-slot="file-create-heading-icon">
                  <Icon name="folder" size="small" />
                </span>
                <span class="truncate">{folderLabel(state().directory, props.screen.file.root)}</span>
              </div>
              <button
                type="button"
                role="menuitem"
                data-slot="file-create-item"
                ref={(element) => queueMicrotask(() => element.focus())}
                onClick={() => setMode("file")}
              >
                <span data-slot="file-create-item-icon">
                  <Icon name="plus" size="small" />
                </span>
                <span>{ctx.t("sidebar.context.newFile")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-slot="file-create-item"
                onClick={() => setMode("folder")}
              >
                <span data-slot="file-create-item-icon">
                  <Icon name="folder-add-left" size="small" />
                </span>
                <span>{ctx.t("sidebar.context.newFolder")}</span>
              </button>
            </Show>
          </div>
        )}
      </Show>
    </Portal>
  )

  return { openNear, contextMenu, view }
}

/** Wraps the file sidebar and opens a "new file / new folder" menu when the blank area is right-clicked. */
export function FileCreateSurface(props: {
  session: MountedSession
  screen: SessionScreen
  class?: string
  children: JSX.Element
}) {
  const create = createFileCreator(props)

  return (
    <>
      <div class={`min-h-0 ${props.class ?? "h-full"}`} onContextMenu={create.contextMenu}>
        {props.children}
      </div>
      {create.view()}
    </>
  )
}
