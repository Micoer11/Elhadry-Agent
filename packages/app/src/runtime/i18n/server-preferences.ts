// Shared preferences live on the server so a web link opened next to the desktop app follows the
// same language. These calls stay CORS-simple: GET/POST with no custom headers or body. When the
// client holds a server password (a web connection outside the local machine), it authenticates
// the same way the API client does.
import { Option, Schema } from "effect"

function authorization(password: string | undefined): { authorization: string } | undefined {
  if (!password) return

  try {
    return { authorization: `Basic ${btoa(`elhadry:${password}`)}` }
  } catch {
    return
  }
}

let loaded = false

/** Whether shared preferences were read successfully, so a client can publish without clobbering them. */
export function hasLoadedServerLocale() {
  return loaded
}

const decodePreferences = Schema.decodeUnknownOption(Schema.Struct({ locale: Schema.optional(Schema.String) }))

export async function loadServerLocale(base: string, password?: string): Promise<string | undefined> {
  try {
    const response = await fetch(`${base.replace(/\/+$/, "")}/api/preferences`, {
      headers: { accept: "application/json", ...authorization(password) },
      cache: "no-store",
      credentials: "same-origin",
    })

    if (!response.ok) return
    const data = decodePreferences(await response.json())
    loaded = true

    return Option.isSome(data) ? data.value.locale : undefined
  } catch {
    return undefined
  }
}

export async function saveServerLocale(base: string, locale: string, password?: string): Promise<boolean> {
  try {
    const auth = authorization(password)

    const response = await fetch(
      `${base.replace(/\/+$/, "")}/api/preferences/update?locale=${encodeURIComponent(locale)}`,
      {
        method: "POST",
        headers: auth,
      },
    )

    return response.ok
  } catch {
    return false
  }
}
