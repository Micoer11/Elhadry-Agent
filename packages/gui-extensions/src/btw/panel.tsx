import { createMemo, createSignal, For, on, Show } from "solid-js"
import { Button } from "@elhadry/ui/button"
import { Icon } from "@elhadry/ui/icon"
import { IconButton } from "@elhadry/ui/icon-button"
import { ScrollView } from "@elhadry/ui/scroll-view"
import { TextShimmer } from "@elhadry/ui/text-shimmer"
import { Tooltip } from "@elhadry/ui/tooltip"
import { showToast } from "@elhadry/ui/toast"
import { Markdown } from "@elhadry/session-ui/markdown"
import { useExtension, type MountedSession } from "../sdk"
import type { BtwModel } from "./model"

export default function SessionBtwPanel(props: { btw: BtwModel; session: MountedSession; id: string }) {
  const ctx = useExtension()
  const system = ctx.system
  const [draft, setDraft] = createSignal("")
  const messages = () => props.btw.messages(props.session, props.id)
  // The opening question titles the panel, so the body holds its answer and every follow-up.
  const conversation = () => messages().slice(1)
  const answer = () => props.btw.answer(props.session, props.id)
  // A new token for each answer, so the copied mark clears when the answer changes.
  const shown = createMemo(on(answer, () => ({})))
  const [copiedAnswer, setCopiedAnswer] = createSignal<object>()
  const copied = () => copiedAnswer() === shown()
  const pending = () => props.btw.pending(props.id)
  const failure = () => props.btw.failure(props.id)

  const copy = () => {
    const value = answer()

    if (!value) return
    void system.copy(value).then(
      () => setCopiedAnswer(shown()),
      () => showToast({ title: ctx.t("common.requestFailed") }),
    )
  }

  const submit = () => {
    const text = draft().trim()

    if (!text || pending()) return
    props.btw.send(props.session, props.id, text)
    setDraft("")
  }

  return (
    <div class="flex h-full min-h-0 flex-col bg-v2-background-bg-base" data-slot="session-btw-panel">
      <div class="flex shrink-0 items-start justify-between gap-3 border-b border-v2-border-border-base px-5 py-4">
        <div class="line-clamp-2 min-w-0 text-13-regular text-text-weak">
          {props.btw.question(props.session, props.id)}
        </div>
        <Show when={answer()}>
          <Tooltip value={copied() ? ctx.t("common.copied") : ctx.t("copy")}>
            <IconButton
              size="small"
              variant="ghost-muted"
              icon={<Icon name={copied() ? "check" : "outline-copy"} />}
              aria-label={copied() ? ctx.t("common.copied") : ctx.t("copy")}
              onClick={copy}
            />
          </Tooltip>
        </Show>
      </div>

      <ScrollView class="min-h-0 flex-1">
        <div class="flex flex-col gap-5 px-5 py-4 pb-8">
          <For each={conversation()}>
            {(message) => (
              <Show
                when={message.role === "user"}
                fallback={<Markdown text={message.text} class="text-14-regular" />}
              >
                <div class="flex justify-end">
                  <div class="max-w-[85%] whitespace-pre-wrap rounded-xl bg-v2-background-bg-layer-02 px-3 py-2 text-14-regular text-text-strong">
                    {message.text}
                  </div>
                </div>
              </Show>
            )}
          </For>

          <Show when={pending()}>
            <div
              data-component="session-working"
              role="status"
              class="flex h-9 items-center text-[13px] font-[530] leading-text-compact"
            >
              <TextShimmer text={ctx.t("session.timeline.working")} active />
            </div>
          </Show>

          <Show when={props.btw.error(props.session, props.id)}>
            <div class="flex flex-col items-start gap-2 rounded-lg bg-v2-background-bg-layer-01 p-3">
              <div class="text-13-regular text-text-weak">{ctx.t("error")}</div>
              <Show when={failure()}>
                {(message) => <div class="break-words text-12-regular text-text-faint">{message()}</div>}
              </Show>
              <Button size="small" variant="outline" onClick={() => props.btw.retry(props.session, props.id)}>
                {ctx.t("retry")}
              </Button>
            </div>
          </Show>
        </div>
      </ScrollView>

      <div class="shrink-0 border-t border-v2-border-border-base p-3">
        <div class="flex items-end gap-2 rounded-lg bg-v2-background-bg-layer-01 px-2 py-1.5 shadow-[inset_0_0_0_0.5px_var(--v2-border-border-muted)] transition-shadow duration-150 focus-within:shadow-[inset_0_0_0_1px_var(--v2-border-border-base)]">
          <textarea
            class="max-h-40 min-h-6 flex-1 resize-none border-0 bg-transparent px-1 py-1 text-13-regular leading-text-compact text-text-strong outline-none placeholder:text-text-faint"
            rows={1}
            value={draft()}
            placeholder={ctx.t("composer.placeholder")}
            aria-label={ctx.t("composer.placeholder")}
            onInput={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
              event.preventDefault()
              submit()
            }}
          />
          <IconButton
            variant="submit"
            class="size-8 shrink-0 rounded-full p-0 shadow-[var(--v2-elevation-button-contrast),inset_0_0_0_0.5px_rgba(255,255,255,0.28)] focus:outline-none focus-visible:outline-none"
            icon={<Icon name="arrow-up-line" />}
            aria-label={ctx.t("composer.send")}
            disabled={!draft().trim() || pending()}
            onClick={submit}
          />
        </div>
      </div>
    </div>
  )
}
