import { batch, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { showToast } from "@elhadry/ui/toast"
import type { MountedSession, SetupContext } from "../sdk"
import type Btw from "./index"

const instructions = [
  "The user is having a side conversation about the main conversation.",
  "Answer the latest user message directly and concisely in markdown, using the side conversation and the main conversation context.",
  "Do not call any tools and do not take any actions.",
].join(" ")

type Message = { role: "user" | "assistant"; text: string }

type StoredChat = {
  readonly id: string
  readonly question: string
  readonly answer?: string
  readonly messages?: readonly Message[]
}

/** One side conversation per tab, kept until the tab closes. Follow-ups keep the whole conversation as context. */
export function createBtw(ctx: SetupContext<typeof Btw>) {
  const controllers = new Map<string, AbortController>()
  const [requests, setRequests] = createStore<{ pending: string[] }>({ pending: [] })
  const [failures, setFailures] = createStore<{ items: { id: string; message: string }[] }>({ items: [] })
  const saved = (session: MountedSession) => ctx.stores.chats(session)

  const stop = (id: string) => {
    controllers.get(id)?.abort()
    controllers.delete(id)
    setRequests("pending", (list) => list.filter((item) => item !== id))
  }

  // In-flight questions keep running when the user leaves their session and answer into its store; only a reload,
  // closing the question's tab or disposing the extension abandons one, which leaves it retryable.
  onCleanup(() => Array.from(controllers.keys()).forEach(stop))

  const entry = (session: MountedSession, id: string) => saved(session).value?.chats.find((item) => item.id === id)
  const pending = (id: string) => requests.pending.includes(id)
  const failure = (id: string) => failures.items.find((item) => item.id === id)?.message
  const clearFailure = (id: string) => setFailures("items", (items) => items.filter((item) => item.id !== id))

  const setFailure = (id: string, message: string) =>
    setFailures("items", (items) => [...items.filter((item) => item.id !== id), { id, message }])

  // Chats stored before follow-ups keep one question and one answer; treat them as a two-message conversation.
  const transcript = (chat: StoredChat): Message[] => {
    if (chat.messages) return [...chat.messages]

    return [
      { role: "user", text: chat.question },
      ...(chat.answer === undefined ? [] : [{ role: "assistant" as const, text: chat.answer }]),
    ]
  }

  const buildPrompt = (messages: readonly Message[]) =>
    [
      instructions,
      "This is a continuing side conversation. Answer the latest user message using the side conversation below and the main conversation context.",
      messages.map((message) => `${message.role === "user" ? "User" : "Assistant"}:\n${message.text}`).join("\n\n"),
    ].join("\n\n")

  // Takes the conversation rather than reading it back, because a new chat's write may still wait for the store to load.
  const generate = (session: MountedSession, id: string, messages: readonly Message[]) => {
    if (pending(id)) return

    const store = saved(session)
    const controller = new AbortController()
    controllers.set(id, controller)
    setRequests("pending", (list) => [...list, id])
    clearFailure(id)

    return (
      session.server.client.session
        .generate(
          { sessionID: session.id, prompt: buildPrompt(messages) },
          { signal: controller.signal },
        )
        .then((result) => {
          if (ctx.signal.aborted || controller.signal.aborted) return
          const text = result.text.trim()

          if (!text) throw new Error("The model returned an empty answer")
          store.update((draft) => {
            const chat = draft.chats.find((item) => item.id === id)

            if (!chat) return
            chat.messages = [...(chat.messages ?? transcript(chat)), { role: "assistant", text }]
            chat.answer = text
          })
        })
        .catch((error) => {
          if (ctx.signal.aborted || controller.signal.aborted) return
          setFailure(id, error instanceof Error ? error.message : String(error))
        })
        .finally(() => {
          if (controllers.get(id) === controller) stop(id)
        })
    )
  }

  const ask = (value?: string) => {
    const question = value?.trim()

    if (!question) {
      showToast({ title: ctx.t("question.required") })

      return
    }

    const session = ctx.sessions.current()

    if (!session?.id) return

    const id = crypto.randomUUID()
    const messages: Message[] = [{ role: "user", text: question }]

    // Pending is set before the panel mounts, so a new tab never flashes its retry state while the first answer loads.
    batch(() => {
      saved(session).update((draft) => {
        draft.chats.push({ id, question, messages })
      })
      void generate(session, id, messages)
      ctx.layout.open(`${ctx.id}:${id}`, session, { tab: "select" })
    })
  }

  const send = (session: MountedSession, id: string, value: string) => {
    const text = value.trim()

    if (!text || pending(id)) return

    const chat = entry(session, id)

    if (!chat) return

    const messages: Message[] = [...transcript(chat), { role: "user", text }]

    batch(() => {
      saved(session).update((draft) => {
        const current = draft.chats.find((item) => item.id === id)

        if (current) current.messages = messages
      })
      void generate(session, id, messages)
    })
  }

  return {
    ask,
    send,
    saved,
    pending,
    failure,
    messages: (session: MountedSession, id: string) => {
      const chat = entry(session, id)

      return chat ? transcript(chat) : []
    },
    question: (session: MountedSession, id: string) => entry(session, id)?.question,
    answer: (session: MountedSession, id: string) => {
      const chat = entry(session, id)

      if (!chat) return
      const messages = transcript(chat)

      return messages.filter((message) => message.role === "assistant").at(-1)?.text
    },
    error: (session: MountedSession, id: string) => {
      const chat = entry(session, id)

      if (!chat) return false
      const messages = transcript(chat)

      return messages.at(-1)?.role === "user" && !pending(id)
    },
    retry: (session: MountedSession, id: string) => {
      const chat = entry(session, id)

      if (!chat) return
      const messages = transcript(chat)

      if (messages.at(-1)?.role !== "user") return
      void generate(session, id, messages)
    },
    /** Closing a tab forgets its conversation. */
    remove: (session: MountedSession, id: string) => {
      stop(id)
      clearFailure(id)
      saved(session).update((draft) => {
        draft.chats = draft.chats.filter((item) => item.id !== id)
      })
    },
  }
}

export type BtwModel = ReturnType<typeof createBtw>
