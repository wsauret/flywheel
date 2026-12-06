import type { UserMessageImage } from "@infra/substrate/events/output-blocks"
import { createContext, useContext, type Accessor } from "solid-js"
import type { QuestionImageReads } from "../../protocol/client/chat/questions/question-images.js"

interface AttachmentImagePresentation {
  readonly visible: Accessor<boolean>
  readonly open?: (image: UserMessageImage, label: string) => void
}

const AttachmentImages = createContext<AttachmentImagePresentation>({ visible: () => true })
export const AttachmentImagesProvider = AttachmentImages.Provider
const ImageClipBottom = createContext<Accessor<number | undefined>>(() => undefined)
export const ImageClipBottomProvider = ImageClipBottom.Provider

/** The main transcript clips images above its overlaid queue dock. */
export function useImageClipBottom(): Accessor<number | undefined> {
  return useContext(ImageClipBottom)
}

/** Images outside an overlay shell render as foreground, without a viewer action. */
export function useAttachmentImages(): AttachmentImagePresentation {
  return useContext(AttachmentImages)
}

const QuestionImages = createContext<QuestionImageReads>()
export const QuestionImagesProvider = QuestionImages.Provider

/** The shell's reads of question images. Outside a shell no reads exist, and
 *  questions show their text alone. */
export function useQuestionImages(): QuestionImageReads | undefined {
  return useContext(QuestionImages)
}
