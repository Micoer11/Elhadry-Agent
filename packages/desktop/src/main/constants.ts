import { app } from "electron"

type Channel = "local" | "dev" | "beta" | "prod"

const raw = import.meta.env.OPENCODE_CHANNEL

export const CHANNEL: Channel = raw === "local" || raw === "dev" || raw === "beta" || raw === "prod" ? raw : "dev"

export const VERSION = app.isPackaged ? app.getVersion() : (process.env.OPENCODE_VERSION ?? app.getVersion())

// The installed identity keeps the existing profile, single-instance lock and update feed. Only the visible
// product name is English; the stored app name stays Elhadry Agent.
const appNames = {
  local: "Elhadry Agent Dev",
  dev: "Elhadry Agent Dev",
  beta: "Elhadry Agent Beta",
  prod: "Elhadry Agent",
} satisfies Record<Channel, string>

const appIDs = {
  local: "ai.elhadry.desktop.dev",
  dev: "ai.elhadry.desktop.dev",
  beta: "ai.elhadry.desktop.beta",
  prod: "ai.elhadry.desktop",
} satisfies Record<Channel, string>

// Visible name used by the window title, native app identity and in-app copy.
export const APP_DISPLAY_NAME = "Personal Agent"

// Local renderer/server mode keeps the dev application identity.
export const APP_NAME = app.isPackaged ? appNames[CHANNEL] : "Elhadry Agent Dev"

export const APP_ID = app.isPackaged ? appIDs[CHANNEL] : "ai.elhadry.desktop.dev"
