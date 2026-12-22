import { Option, Schema } from "effect"
import type { SessionInfo } from "@elhadry/client/promise"
import { displayName } from "@elhadry/ui/project-avatar"
import { pathKey } from "@/workspaces/path-key"
import { isProjectDirectory } from "@/workspaces/paths"

export function compareSessionTime(a: SessionInfo, b: SessionInfo) {
  const updated = (b.time.updated ?? b.time.created) - (a.time.updated ?? a.time.created)

  if (updated !== 0) return updated

  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

type ProjectAppearance = {
  name?: string
  worktree: string
  icon?: { color?: string; url?: string; override?: string }
}

function withProjectAppearance<T extends ProjectAppearance>(metadata: T, appearance?: ProjectAppearance) {
  if (!appearance || appearance === metadata) return metadata

  return { ...metadata, name: displayName(appearance), icon: appearance.icon }
}

export function homeProjectDirectories(result: string | string[] | null) {
  if (!result) return []

  return Array.isArray(result) ? result : [result]
}

export function projectForSession<T extends { id?: string; worktree: string; sandboxes?: string[] }>(
  session: SessionInfo,
  projects: T[],
) {
  const matching = projects.filter((project) => project.id === session.projectID)

  if (matching.length === 1) return matching[0]

  if (matching.length > 1) {
    const directory = pathKey(session.location.directory)

    const exact =
      matching.find((project) => pathKey(project.worktree) === directory) ??
      matching.find((project) => project.sandboxes?.some((sandbox) => pathKey(sandbox) === directory))

    if (exact) return exact

    return (
      matching
        .filter((project) => isProjectDirectory(project, session.location.directory))
        .sort((a, b) => b.worktree.length - a.worktree.length)[0] ?? matching.at(-1)
    )
  }

  const directory = pathKey(session.location.directory)

  const exact =
    projects.find((project) => pathKey(project.worktree) === directory) ??
    projects.find((project) => project.sandboxes?.some((sandbox) => pathKey(sandbox) === directory))

  if (exact) return exact

  return projects
    .filter((project) => isProjectDirectory(project, session.location.directory))
    .sort((a, b) => b.worktree.length - a.worktree.length)[0]
}

export function resolveProjectForSession<
  T extends { id?: string; worktree: string; sandboxes?: string[] },
  U extends { id?: string; worktree: string; sandboxes?: string[] },
>(session: SessionInfo, opened: T[], stored: U[]) {
  const current = projectForSession(session, opened)

  if (current?.id === session.projectID) {
    const unresolved = opened.find(
      (project) => !project.id && pathKey(project.worktree) === pathKey(session.location.directory),
    )

    if (!unresolved) return current
    const canonical = projectForSession(session, stored)

    if (canonical?.id === session.projectID && pathKey(canonical.worktree) === pathKey(unresolved.worktree))
      return unresolved

    return current
  }

  const synced = projectForSession(session, stored)

  if (synced?.id !== session.projectID) return current ?? synced

  if (current && !current.id && pathKey(current.worktree) === pathKey(session.location.directory)) return current

  return synced
}

export function resolveSessionDetailsProject<
  T extends ProjectAppearance & { id?: string; sandboxes?: string[] },
  U extends ProjectAppearance & { id?: string; sandboxes?: string[] },
>(session: SessionInfo, opened: T[], stored: U[]) {
  const metadata = projectForSession(session, stored)

  if (!metadata) return

  return withProjectAppearance(metadata, resolveProjectForSession(session, opened, stored))
}

const decodeErrorData = Schema.decodeUnknownOption(
  Schema.Struct({ data: Schema.Struct({ message: Schema.String }) }),
)

export const errorMessage = <Input>(err: Input, fallback: string) => {
  const decoded = decodeErrorData(err)

  if (Option.isSome(decoded) && decoded.value.data.message) return decoded.value.data.message

  if (err instanceof Error) return err.message

  return fallback
}
