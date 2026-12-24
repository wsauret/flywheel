import { useRenderer } from "@opentui/solid"
import { useToast } from "@tui/context/toast"
import { copyNotice, type Clipboard } from "../terminal/clipboard.js"
import { consumeSelectedText } from "../terminal/selection.js"

export function useCopySelection(clipboard: Clipboard): () => boolean {
  const renderer = useRenderer()
  const toast = useToast()

  return () => {
    const text = consumeSelectedText(renderer)
    if (!text) return false

    void clipboard.copy(text).then((outcome) => toast.show(copyNotice(outcome)))
    return true
  }
}
