import { onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useLanguage } from "@/runtime/i18n/language"

const MAX_QUOTE_LENGTH = 8000

export function SelectionQuoteButton(props: {
  container: () => HTMLElement | undefined
  available: () => boolean
  onQuote: (text: string) => void
}) {
  const language = useLanguage()

  const [state, setState] = createStore<{
    visible: boolean
    text: string
    left: number
    top: number
    placement: "above" | "below"
  }>({
    visible: false,
    text: "",
    left: 0,
    top: 0,
    placement: "above",
  })

  let frame = 0
  let pressing = false

  const hide = () => {
    if (state.visible) setState({ visible: false, text: "" })
  }

  const update = () => {
    frame = 0

    if (pressing || !props.available()) return hide()
    const container = props.container()
    const selection = window.getSelection()

    if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) return hide()
    const range = selection.getRangeAt(0)
    const ancestor = range.commonAncestorContainer
    const element = ancestor instanceof Element ? ancestor : ancestor.parentElement

    if (
      !element ||
      !container.contains(element) ||
      element.closest(
        "input, textarea, select, [contenteditable='true'], [data-component='composer'], [data-prevent-selection-quote]",
      )
    )
      return hide()

    const text = selection
      .toString()
      .replace(/\u200B/g, "")
      .trim()

    if (!text) return hide()
    const bounds = container.getBoundingClientRect()
    const rect = range.getBoundingClientRect()

    if ((rect.width === 0 && rect.height === 0) || rect.bottom <= bounds.top || rect.top >= bounds.bottom) return hide()

    const left = Math.min(Math.max(rect.left + rect.width / 2, 78), window.innerWidth - 78)
    const above = rect.top - 8 >= 44

    setState({
      visible: true,
      text: text.slice(0, MAX_QUOTE_LENGTH),
      left,
      top: above ? rect.top - 8 : rect.bottom + 8,
      placement: above ? "above" : "below",
    })
  }

  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update)
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.target instanceof Element && event.target.closest("[data-component='selection-quote-button']")) return
    pressing = true
    hide()
  }

  const onPointerUp = () => {
    if (!pressing) return
    pressing = false
    schedule()
  }

  onMount(() => {
    document.addEventListener("selectionchange", schedule)
    window.addEventListener("scroll", schedule, true)
    window.addEventListener("resize", schedule)
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("pointerup", onPointerUp, true)
    document.addEventListener("pointercancel", onPointerUp, true)
    onCleanup(() => {
      if (frame) cancelAnimationFrame(frame)
      document.removeEventListener("selectionchange", schedule)
      window.removeEventListener("scroll", schedule, true)
      window.removeEventListener("resize", schedule)
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("pointerup", onPointerUp, true)
      document.removeEventListener("pointercancel", onPointerUp, true)
    })
  })

  const quote = () => {
    if (!state.visible) return
    const text = state.text
    hide()
    window.getSelection()?.removeAllRanges()
    props.onQuote(text)
  }

  return (
    <Show when={state.visible}>
      <Portal>
        <button
          type="button"
          data-component="selection-quote-button"
          aria-label={language.t("session.selection.quote")}
          class="fixed z-[80] flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--v2-border-border-base)] bg-v2-background-bg-layer-02 px-3 text-[12px] font-[530] leading-4 text-v2-text-text-contrast shadow-[0_8px_24px_rgba(0,0,0,0.28)] transition-[background-color,transform] duration-150 hover:bg-v2-background-bg-layer-03 active:scale-[0.97]"
          style={{
            left: `${state.left}px`,
            top: `${state.top}px`,
            transform: state.placement === "above" ? "translate(-50%, -100%)" : "translate(-50%, 0)",
          }}
          onMouseDown={(event) => event.preventDefault()}
          onPointerDown={(event) => event.preventDefault()}
          onClick={quote}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" class="shrink-0">
            <path
              d="M6.2 3.8C4.1 4.8 3 6.5 3 8.8V12h4.1V8.1H5.2c.1-1.1.6-2 1.7-2.7L6.2 3.8Zm6.1 0c-2.1 1-3.2 2.7-3.2 5v3.2h4.1V8.1H11.3c.1-1.1.6-2 1.7-2.7l-.7-1.6Z"
              fill="currentColor"
            />
          </svg>
          <span>{language.t("session.selection.quote")}</span>
        </button>
      </Portal>
    </Show>
  )
}
