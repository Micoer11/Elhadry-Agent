import { createMemo, createSignal, on, onCleanup, For, Show } from "solid-js"
import { checksum } from "@elhadry/util/encode"
import { Icon } from "@elhadry/ui/icon"
import { Button } from "@elhadry/ui/button"
import { ScrollView } from "@elhadry/ui/scroll-view"
import { showToast } from "@elhadry/ui/toast"
import { useI18n } from "@elhadry/ui/context/i18n"
import { File } from "@elhadry/session-ui/file"
import { Markdown } from "@elhadry/session-ui/markdown"
import type { SessionMessageInfo } from "@elhadry/client/promise"
import { lastAssistantWithUsage } from "@elhadry/client/solid"
import { createKeyed, useExtension, type MountedSession } from "../sdk"
import { catalogModel, syncCatalog } from "./catalog"
import { fetchSessionExport, sessionExportFilename } from "./export"
import { createSessionContextFormatter } from "./format"

function RawMessageContent(props: { message: SessionMessageInfo; onRendered: () => void }) {
  const file = createMemo(() => {
    const contents = JSON.stringify(props.message, null, 2)

    return {
      name: `${props.message.type}-${props.message.id}.json`,
      contents,
      cacheKey: checksum(contents),
    }
  })

  return (
    <File
      mode="text"
      file={file()}
      overflow="wrap"
      class="select-text"
      onRendered={() => requestAnimationFrame(props.onRendered)}
    />
  )
}

function RawMessage(props: {
  message: SessionMessageInfo
  onRendered: () => void
  time: (value: number | undefined) => string
}) {
  const [open, setOpen] = createSignal(false)

  return (
    <div class="ctx-raw-item" data-open={open() ? "" : undefined}>
      <button
        type="button"
        class="ctx-raw-trigger"
        aria-expanded={open()}
        onClick={() => setOpen((value) => !value)}
      >
        <span class="ctx-raw-role" data-role={props.message.type}>
          {props.message.type}
        </span>
        <span class="ctx-raw-main">
          <span class="ctx-raw-id">
            <bdi dir="ltr">{props.message.id}</bdi>
          </span>
          <span class="ctx-raw-time">
            <bdi dir="auto">{props.time(props.message.time.created)}</bdi>
          </span>
        </span>
        <Icon name="chevron-down" size="small" class="ctx-raw-chevron" />
      </button>
      <Show when={open()}>
        <div class="ctx-raw-body">
          <RawMessageContent message={props.message} onRendered={props.onRendered} />
        </div>
      </Show>
    </div>
  )
}

const emptyMessages: SessionMessageInfo[] = []

export default function SessionContextTab(props: { session: MountedSession }) {
  const ctx = useExtension()
  const layout = ctx.layout
  const system = ctx.system
  const i18n = useI18n()
  const data = () => props.session.server.data
  syncCatalog(() => props.session)

  const info = createMemo(() => (props.session.id ? data().session.get(props.session.id) : undefined))

  const messages = createMemo(
    () => {
      const id = props.session.id

      if (!id) return emptyMessages

      return data().session.message.list(id)
    },
    emptyMessages,
    { equals: same },
  )

  const usd = createMemo(
    () =>
      new Intl.NumberFormat(i18n.locale(), {
        style: "currency",
        currency: "USD",
      }),
  )

  // Same step as the TUI and the header button: after the last completed compaction and before an undo boundary.
  const context = createMemo(() => {
    const message = lastAssistantWithUsage(messages(), info()?.revert?.messageID)

    if (!message) return
    const entry = catalogModel(props.session, message.model)

    const total =
      message.tokens.input +
      message.tokens.output +
      message.tokens.reasoning +
      message.tokens.cache.read +
      message.tokens.cache.write

    return {
      message,
      tokens: message.tokens,
      providerLabel: entry?.provider.name ?? message.model.providerID,
      modelLabel: entry?.model?.name ?? message.model.id,
      limit: entry?.model?.limit.context,
      input: message.tokens.input,
      total,
      usage: entry?.model?.limit.context ? Math.round((total / entry.model.limit.context) * 100) : null,
    }
  })

  const formatter = createMemo(() => createSessionContextFormatter(i18n.locale()))

  // A root session's cost includes its subagent sessions, as in the TUI.
  const cost = createMemo(() => usd().format(props.session.id ? data().session.cost(props.session.id) : 0))

  const counts = createMemo(() => {
    const all = messages()
    const user = all.reduce((count, message) => count + (message.type === "user" ? 1 : 0), 0)
    const assistant = all.reduce((count, message) => count + (message.type === "assistant" ? 1 : 0), 0)

    return {
      all: all.length,
      user,
      assistant,
    }
  })

  const systemPrompt = createMemo(() => {
    const system = messages().findLast((message) => message.type === "system")?.text

    if (!system) return
    const trimmed = system.trim()

    if (!trimmed) return

    return trimmed
  })

  const sessionTitle = () => info()?.title ?? (props.session.id || "—")

  const providerLabel = createMemo(() => context()?.providerLabel ?? "—")

  const modelLabel = createMemo(() => context()?.modelLabel ?? "—")

  const usageNow = () => {
    const value = context()?.usage

    if (value === undefined || value === null || Number.isNaN(value)) return 0

    return Math.min(100, Math.max(0, value))
  }

  const usageWidth = () => `${usageNow()}%`

  const exportSession = async () => {
    const sessionID = props.session.id

    if (!sessionID) return

    try {
      const data = await fetchSessionExport({
        sessionID,
        api: props.session.server.client,
      })

      const filename = sessionExportFilename(data.info)

      if (!(await system.save({ name: filename, content: JSON.stringify(data, null, 2) }))) return
      showToast({
        variant: "success",
        // Solid resolves JSX accessors under the toast's render owner, not this imperative call site.
        icon: () => <Icon name="circle-check" />,
        title: ctx.t("export.success.title"),
        description: ctx.t("export.success.description", { filename }),
      })
    } catch (err) {
      showToast({
        variant: "error",
        title: ctx.t("export.failed.title"),
        description: err instanceof Error ? err.message : ctx.t("export.failed.description"),
      })
    }
  }

  let scroll: HTMLDivElement | undefined
  let frame: number | undefined
  let pending: { x: number; y: number } | undefined

  const restoreScroll = () => {
    const el = scroll

    if (!el) return

    const s = layout.scroll.get(props.session, "context")

    if (!s) return

    if (el.scrollTop !== s.y) el.scrollTop = s.y

    if (el.scrollLeft !== s.x) el.scrollLeft = s.x
  }

  const handleScroll = (event: Event & { currentTarget: HTMLDivElement }) => {
    pending = {
      x: event.currentTarget.scrollLeft,
      y: event.currentTarget.scrollTop,
    }

    if (frame !== undefined) return

    frame = requestAnimationFrame(() => {
      frame = undefined

      const next = pending
      pending = undefined

      if (!next) return

      layout.scroll.set(props.session, "context", next)
    })
  }

  // Restores the stored scroll a frame after the messages change; on mount the viewport ref restores it.
  createKeyed(
    createMemo(on(messages, (list) => list, { defer: true })),
    () => void requestAnimationFrame(restoreScroll),
  )

  onCleanup(() => {
    if (frame === undefined) return
    cancelAnimationFrame(frame)
  })

  return (
    <ScrollView
      class="@container h-full"
      viewportRef={(el) => {
        scroll = el
        restoreScroll()
      }}
      onScroll={handleScroll}
    >
      <div
        data-slot="session-usage-content"
        class="ctx-panel px-4 pt-4 pb-6 flex flex-col gap-4 md:px-6 md:pb-10"
      >
        <section class="ctx-card">
          <header class="ctx-card-header">
            <h3 class="ctx-card-title">{ctx.t("stats.session")}</h3>
            <Button
              size="small"
              variant="outline"
              icon="download"
              class="ctx-export"
              onClick={() => void exportSession()}
            >
              {ctx.t("export.session")}
            </Button>
          </header>
          <div class="ctx-session-head">
            <div class="ctx-session-name" dir="auto">
              {sessionTitle()}
            </div>
            <Show when={props.session.id}>
              {(id) => (
                <div class="ctx-session-id">
                  <bdi dir="ltr">{id()}</bdi>
                </div>
              )}
            </Show>
          </div>
          <div class="ctx-route">
            <div class="ctx-route-item">
              <span class="ctx-route-label">{ctx.t("stats.provider")}</span>
              <span class="ctx-route-value" dir="auto">
                {providerLabel()}
              </span>
            </div>
            <div class="ctx-route-item">
              <span class="ctx-route-label">{ctx.t("stats.model")}</span>
              <span class="ctx-route-value">
                <bdi dir="ltr">{modelLabel()}</bdi>
              </span>
            </div>
          </div>
          <dl class="ctx-fact-grid">
            <div class="ctx-fact-tile">
              <dt>{ctx.t("stats.messages")}</dt>
              <dd>{counts().all.toLocaleString(i18n.locale())}</dd>
            </div>
            <div class="ctx-fact-tile">
              <dt>{ctx.t("stats.totalCost")}</dt>
              <dd>
                <bdi dir="ltr">{cost()}</bdi>
              </dd>
            </div>
            <div class="ctx-fact-tile">
              <dt>{ctx.t("stats.userMessages")}</dt>
              <dd>{counts().user.toLocaleString(i18n.locale())}</dd>
            </div>
            <div class="ctx-fact-tile">
              <dt>{ctx.t("stats.assistantMessages")}</dt>
              <dd>{counts().assistant.toLocaleString(i18n.locale())}</dd>
            </div>
          </dl>
          <dl class="ctx-time-rows">
            <div class="ctx-time-row">
              <dt>{ctx.t("stats.sessionCreated")}</dt>
              <dd>
                <bdi dir="auto">{formatter().time(info()?.time.created)}</bdi>
              </dd>
            </div>
            <div class="ctx-time-row">
              <dt>{ctx.t("stats.lastActivity")}</dt>
              <dd>
                <bdi dir="auto">{formatter().time(context()?.message.time.created)}</bdi>
              </dd>
            </div>
          </dl>
        </section>

        <section class="ctx-card">
          <header class="ctx-card-header">
            <h3 class="ctx-card-title">{ctx.t("usage.usage")}</h3>
            <span class="ctx-card-meta">
              {ctx.t("stats.limit")} <bdi dir="auto">{formatter().number(context()?.limit)}</bdi>
            </span>
          </header>
          <div class="ctx-usage-head">
            <div class="ctx-usage-block">
              <span class="ctx-usage-label">{ctx.t("stats.totalTokens")}</span>
              <span class="ctx-usage-value">
                <bdi dir="ltr">{formatter().number(context()?.total)}</bdi>
              </span>
            </div>
            <div class="ctx-usage-block ctx-usage-block--end">
              <span class="ctx-usage-label">{ctx.t("stats.usage")}</span>
              <span class="ctx-usage-percent">
                <bdi dir="ltr">{formatter().percent(context()?.usage)}</bdi>
              </span>
            </div>
          </div>
          <div
            class="ctx-meter"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={usageNow()}
            aria-label={ctx.t("stats.usage")}
          >
            <div class="ctx-meter-fill" style={{ width: usageWidth() }} />
          </div>
          <dl class="ctx-token-grid">
            <div class="ctx-token">
              <dt>{ctx.t("stats.inputTokens")}</dt>
              <dd>
                <bdi dir="ltr">{formatter().number(context()?.input)}</bdi>
              </dd>
            </div>
            <div class="ctx-token">
              <dt>{ctx.t("stats.outputTokens")}</dt>
              <dd>
                <bdi dir="ltr">{formatter().number(context()?.tokens.output)}</bdi>
              </dd>
            </div>
            <div class="ctx-token">
              <dt>{ctx.t("stats.reasoningTokens")}</dt>
              <dd>
                <bdi dir="ltr">{formatter().number(context()?.tokens.reasoning)}</bdi>
              </dd>
            </div>
            <div class="ctx-token ctx-token--wide">
              <dt>{ctx.t("stats.cacheTokens")}</dt>
              <dd>
                <bdi dir="ltr">
                  {formatter().number(context()?.tokens.cache.read)} / {formatter().number(context()?.tokens.cache.write)}
                </bdi>
              </dd>
            </div>
          </dl>
        </section>

        <Show when={systemPrompt()}>
          {(prompt) => (
            <section class="ctx-card">
              <header class="ctx-card-header">
                <h3 class="ctx-card-title">{ctx.t("systemPrompt.title")}</h3>
              </header>
              <div class="ctx-prompt">
                <Markdown text={prompt()} class="text-12-regular" />
              </div>
            </section>
          )}
        </Show>

        <section class="ctx-card">
          <header class="ctx-card-header">
            <h3 class="ctx-card-title">{ctx.t("rawMessages.title")}</h3>
            <span class="ctx-count">{messages().length.toLocaleString(i18n.locale())}</span>
          </header>
          <Show
            when={messages().length > 0}
            fallback={<div class="ctx-raw-empty">{ctx.t("rawMessages.empty")}</div>}
          >
            <div class="ctx-raw-list">
              <For each={messages()}>
                {(message) => <RawMessage message={message} onRendered={restoreScroll} time={formatter().time} />}
              </For>
            </div>
          </Show>
        </section>
      </div>
    </ScrollView>
  )
}

function same<T>(a: readonly T[] | undefined, b: readonly T[] | undefined) {
  if (a === b) return true

  if (!a || !b) return false

  if (a.length !== b.length) return false

  return a.every((x, i) => x === b[i])
}
