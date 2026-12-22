import { createEffect, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialog } from "@elhadry/ui/context/dialog"
import { ImagePreview, VideoPreview } from "@elhadry/ui/image-preview"
import { readLocalMedia } from "@/runtime/server/image"
import { useServerSDK } from "@/runtime/server/client"
import { resolveBlobUrl } from "@/runtime/persistence/drafts"
import { useWorkspaceLocation } from "@/workspaces/location"
import type { ComposerMediaKind } from "./media-kind"

export function ComposerMediaThumb(props: {
  url: string
  name: string
  kind: ComposerMediaKind
  onOpen?: () => void
  children?: JSX.Element
}) {
  return (
    <div
      data-slot="composer-attachment-thumb"
      data-type={props.kind}
      data-clickable={props.onOpen ? "true" : undefined}
      onClick={() => props.onOpen?.()}
    >
      <Show
        when={props.kind === "video"}
        fallback={<img data-slot="composer-attachment-image" src={props.url} alt={props.name} draggable={false} />}
      >
        <video
          data-slot="composer-attachment-video"
          src={props.url}
          muted
          playsinline
          preload="auto"
          aria-label={props.name}
        />
        <Show when={props.onOpen}>
          <span data-slot="composer-attachment-play" aria-hidden="true">
            <svg viewBox="0 0 16 16" fill="currentColor">
              <path d="M5.2 3.4c0-.8.9-1.3 1.6-.9l6.4 4.1c.6.4.6 1.3 0 1.7l-6.4 4.1c-.7.4-1.6-.1-1.6-.9V3.4Z" />
            </svg>
          </span>
        </Show>
      </Show>
      {props.children}
    </div>
  )
}

/** An upload in progress previews its local file on click; no bytes wait on the server. */
export function ComposerUploadMedia(props: {
  url: string
  name: string
  kind: ComposerMediaKind
  children?: JSX.Element
}) {
  const dialog = useDialog()

  const open = () => {
    dialog.show(() =>
      props.kind === "video" ? (
        <VideoPreview src={props.url} alt={props.name} />
      ) : (
        <ImagePreview src={props.url} alt={props.name} />
      ),
    )
  }

  return (
    <ComposerMediaThumb url={props.url} name={props.name} kind={props.kind} onOpen={open}>
      {props.children}
    </ComposerMediaThumb>
  )
}

/** A path-delivered image or video loads its bytes on demand; until then (or if unreadable) it stays a file card. */
export function ComposerPathMedia(props: {
  path: string
  name: string
  kind: ComposerMediaKind
  fallback: JSX.Element
}) {
  const dialog = useDialog()
  const sdk = useServerSDK()
  const location = useWorkspaceLocation()
  const [state, setState] = createStore<{ url?: string }>({})

  createEffect(() => {
    const path = props.path
    const directory = location().directory
    const api = sdk.api
    const controller = new AbortController()
    let objectUrl: string | undefined
    setState("url", undefined)
    void readLocalMedia(api, directory, path, controller.signal).then(
      (blob) => {
        if (!blob || controller.signal.aborted) return
        objectUrl = URL.createObjectURL(blob)
        setState("url", objectUrl)
      },
      () => undefined,
    )
    onCleanup(() => {
      controller.abort()

      if (objectUrl) URL.revokeObjectURL(objectUrl)
    })
  })

  const open = () => {
    const url = state.url

    if (!url) return
    dialog.show(() =>
      props.kind === "video" ? (
        <VideoPreview src={url} alt={props.name} />
      ) : (
        <ImagePreview src={url} alt={props.name} />
      ),
    )
  }

  return (
    <Show when={state.url} fallback={props.fallback}>
      {(url) => <ComposerMediaThumb url={url()} name={props.name} kind={props.kind} onOpen={open} />}
    </Show>
  )
}

/** A draft-store image or video resolves its object URL on first show, so a restored draft can preview without sending. */
export function ComposerBlobMedia(props: {
  blob: { id: string; url?: string }
  name: string
  kind: ComposerMediaKind
  fallback: JSX.Element
  onOpen?: () => void
}) {
  const [state, setState] = createStore<{ url?: string }>({ url: props.blob.url || undefined })

  createEffect(() => {
    const blob = props.blob
    const current = blob.url || undefined

    if (current) {
      setState("url", current)

      return
    }

    setState("url", undefined)
    let cancelled = false
    void resolveBlobUrl({ id: blob.id, url: blob.url }).then((url) => {
      if (cancelled || !url) return
      setState("url", url)
    })
    onCleanup(() => {
      cancelled = true
    })
  })

  return (
    <Show when={state.url} fallback={props.fallback}>
      {(url) => <ComposerMediaThumb url={url()} name={props.name} kind={props.kind} onOpen={props.onOpen} />}
    </Show>
  )
}
