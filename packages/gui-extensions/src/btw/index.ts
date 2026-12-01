import { Schema } from "effect"
import { Extension, Store } from "../sdk"
import en from "./i18n/en"

const Message = Schema.Struct({
  role: Schema.Union([Schema.Literal("user"), Schema.Literal("assistant")]),
  text: Schema.String,
})

const Chat = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  // Kept for chats stored before a side conversation kept more than one answer.
  answer: Schema.optional(Schema.String),
  // The whole side conversation, oldest first. Absent on chats stored before follow-ups existed.
  messages: Schema.optional(Schema.Array(Message)),
})

const Chats = Schema.Struct({ chats: Schema.Array(Chat) })

export default Extension.define({
  id: "btw",
  stores: {
    // Each open /btw tab's conversation, kept until its tab closes.
    chats: Store.session(Chats, { chats: [] }),
  },
  i18n: { en, ar: () => import("./i18n/ar") },
})
