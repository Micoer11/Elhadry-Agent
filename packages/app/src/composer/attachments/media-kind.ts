export type ComposerMediaKind = "image" | "video"

// Mirrors the local media reader: only these extensions can be loaded and previewed.
const imageExtensions = new Set(["png", "jpeg", "jpg", "gif", "webp", "svg", "avif", "bmp", "ico"])

const videoExtensions = new Set(["mp4", "m4v", "webm", "mov", "ogv", "mkv", "avi"])

export function composerMediaKind(mime: string | undefined, nameOrPath: string): ComposerMediaKind | undefined {
  const type = mime?.split(";", 1)[0]?.trim().toLowerCase() ?? ""

  if (type.startsWith("image/")) return "image"

  if (type.startsWith("video/")) return "video"

  const extension = nameOrPath.match(/\.([^./\\]+)$/)?.[1]?.toLowerCase() ?? ""

  if (imageExtensions.has(extension)) return "image"

  if (videoExtensions.has(extension)) return "video"

  return undefined
}
