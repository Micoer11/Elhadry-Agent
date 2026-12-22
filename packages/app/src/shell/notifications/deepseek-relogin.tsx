import { onCleanup } from "solid-js"
import { useDialog } from "@elhadry/ui/context/dialog"

const openers = new Map<string, () => void>()

/**
 * Registers an owner-bound opener for the DeepSeek re-login dialog. Notification state is created
 * above the server context, so the dialog has to be opened by a component below it.
 */
export function DeepSeekReloginHost(props: { serverKey: string }) {
  const dialog = useDialog()

  const open = () => {
    void import("@/providers/connect/dialog")
      .then(({ DialogConnectProvider, useProviderConnectController }) => {
        const controller = useProviderConnectController()
        controller.select("deepseek-account")
        void dialog.show(() => <DialogConnectProvider controller={controller} />)
      })
      .catch(() => undefined)
  }

  openers.set(props.serverKey, open)

  onCleanup(() => {
    if (openers.get(props.serverKey) === open) openers.delete(props.serverKey)
  })

  return null
}

export function openDeepSeekReloginDialog(serverKey: string): boolean {
  const open = openers.get(serverKey)

  if (!open) return false

  open()

  return true
}
