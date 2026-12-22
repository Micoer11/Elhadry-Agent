import { useNavigate } from "@solidjs/router"
import { batch, createEffect, createMemo } from "solid-js"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useGlobal } from "@/runtime/server/runtime"
import { useLayout } from "@/shell/state/layout"
import { tabHref, tabKey, useTabs, type Tab } from "@/shell/tabs/tabs"

type RootAction =
  | { type: "idle" }
  | { type: "existing"; tab: Tab }
  | { type: "open"; conn: ServerConnection.Any; server: ServerConnection.Key; directory: string }

/** The root route opens the default project in a draft, or returns to the most recent open tab. */
export function RootRoute() {
  const layout = useLayout()
  const servers = useServers()
  const global = useGlobal()
  const tabs = useTabs()
  const navigate = useNavigate()

  const action = createMemo<RootAction>(() => {
    if (layout.route().type !== "root") return { type: "idle" }

    if (!servers.hydrated() || !layout.ready() || !tabs.ready() || !tabs.recentReady()) return { type: "idle" }

    if (tabs.store.length > 0) {
      const recent = tabs.recentKey()

      const tab =
        (recent ? tabs.store.find((item) => tabKey(item) === recent) : undefined) ?? tabs.store[tabs.store.length - 1]

      return tab ? { type: "existing", tab } : { type: "idle" }
    }

    const selection = layout.home.selection()
    const conn = servers.visible.find((item) => ServerConnection.key(item) === selection.server) ?? servers.visible[0]

    if (!conn) return { type: "idle" }

    const ctx = global.ensureServerCtx(conn)
    const projects = ctx.projects.list()
    const synced = ctx.sync.data.project

    const project =
      projects.find((item) => item.worktree === selection.directory) ??
      projects.find((item) => item.worktree === ctx.projects.last()) ??
      projects[0] ??
      synced.find((item) => item.worktree === selection.directory) ??
      synced[0]

    if (!project) return { type: "idle" }

    return { type: "open", conn, server: ServerConnection.key(conn), directory: project.worktree }
  })

  let pending = false

  createEffect(() => {
    const next = action()

    if (layout.route().type !== "root") {
      pending = false

      return
    }

    if (pending || next.type === "idle") return

    if (next.type === "existing") {
      pending = true
      tabs.remember(next.tab)
      navigate(tabHref(next.tab), { replace: true })

      return
    }

    pending = true
    const ctx = global.ensureServerCtx(next.conn)
    batch(() => {
      ctx.projects.open(next.directory)
      ctx.projects.touch(next.directory)
      layout.home.setSelection({ server: next.server, directory: next.directory })
    })
    void tabs.newDraft({ server: next.server, directory: next.directory })
  })

  return null
}
