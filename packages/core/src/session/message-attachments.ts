export * as SessionMessageAttachments from "./message-attachments.js"

/**
 * Path attachments travel in user message `metadata.attachments`; each one adds a model-facing line to the prompt
 * text so the model can open the file from its server path. These helpers keep removal and projection in agreement.
 */
export function attachmentReferences(metadata: Record<string, unknown> | undefined): ReadonlyArray<unknown> {
  const attachments = metadata?.attachments
  return Array.isArray(attachments) ? attachments : []
}

export function attachmentReferencePath(reference: unknown): string | undefined {
  if (!reference || typeof reference !== "object") return undefined
  const path = (reference as { path?: unknown }).path
  return typeof path === "string" ? path : undefined
}

/** The model-facing line a path attachment appends to the prompt text. */
export function formatAttachmentReferenceLine(path: string) {
  return `Attached file: \`${path}\``
}

/**
 * Drops the prompt lines of removed path attachments while keeping the user's own text and any comment notes.
 * Reference lines are appended right after the user's text, so when the display text is known only lines after it
 * are rewritten. Duplicate references each own one line.
 */
export function stripAttachmentReferenceLines(
  text: string,
  displayText: string | undefined,
  paths: ReadonlyArray<string>,
) {
  if (paths.length === 0) return text
  const counts = new Map<string, number>()
  for (const path of paths) {
    const line = formatAttachmentReferenceLine(path)
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  let head = ""
  let tail = text
  if (displayText && text.startsWith(displayText + "\n")) {
    head = displayText + "\n"
    tail = text.slice(head.length)
  }
  const kept = tail.split("\n").filter((line) => {
    const count = counts.get(line)
    if (!count) return true
    if (count === 1) counts.delete(line)
    else counts.set(line, count - 1)
    return false
  })
  return head + kept.join("\n")
}
