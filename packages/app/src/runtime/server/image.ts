import { getDirectory, getFilename } from "@elhadry/util/path"
import type { OpenCodeClient } from "@elhadry/client/promise"

const types = new Map([
  ["png", "image/png"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["svg", "image/svg+xml"],
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
  ["ico", "image/x-icon"],
])

const videos = new Map([
  ["mp4", "video/mp4"],
  ["m4v", "video/mp4"],
  ["webm", "video/webm"],
  ["mov", "video/quicktime"],
  ["ogv", "video/ogg"],
  ["mkv", "video/x-matroska"],
  ["avi", "video/x-msvideo"],
])

export async function readLocalImage(
  api: Pick<OpenCodeClient, "file">,
  directory: string,
  path: string,
  signal: AbortSignal,
): Promise<Blob | undefined> {
  const drive = /^[a-z]:\//i.test(path)

  if (/^[\\/]{2}/.test(path) || (!drive && /^[a-z][a-z\d+.-]*:/i.test(path))) return
  const type = types.get(path.match(/\.([^./]+)$/)?.[1]?.toLowerCase() ?? "")

  if (!type) return
  const absolute = drive || path.startsWith("/")

  // Scope absolute images to their parent, including files outside the project.
  const bytes = await api.file.read(
    {
      path: absolute ? getFilename(path) : path,
      location: { directory: absolute ? getDirectory(path) : directory },
    },
    { signal },
  )

  return new Blob([new Uint8Array(bytes)], { type })
}

/**
 * Reads a local image or video attachment by path. Unlike markdown images, uploaded path references can carry
 * Windows backslash paths, so drive paths are detected on both separators and normalized before the scoped read.
 */
export async function readLocalMedia(
  api: Pick<OpenCodeClient, "file">,
  directory: string,
  path: string,
  signal: AbortSignal,
): Promise<Blob | undefined> {
  const drive = /^[a-z]:[\\/]/i.test(path)

  if (/^[\\/]{2}/.test(path) || (!drive && /^[a-z][a-z\d+.-]*:/i.test(path))) return
  const extension = path.match(/\.([^./\\]+)$/)?.[1]?.toLowerCase() ?? ""
  const type = types.get(extension) ?? videos.get(extension)

  if (!type) return
  const absolute = drive || path.startsWith("/")
  const normalized = path.replaceAll("\\", "/")

  const bytes = await api.file.read(
    {
      path: absolute ? getFilename(normalized) : normalized,
      location: { directory: absolute ? getDirectory(normalized) : directory },
    },
    { signal },
  )

  return new Blob([new Uint8Array(bytes)], { type })
}
