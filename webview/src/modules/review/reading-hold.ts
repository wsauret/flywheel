import { createHeldViewport } from "../../app/transcript/reading/place/held-viewport.js"

/** What a file gives the scroller that shows it. */
interface ReviewSection {
  /** Mounts the rows near the viewport as it stands now. */
  measure(): void
  /** The mounted rows and comments, in the order of the page. */
  landmarks(): Iterable<HTMLElement>
}

/** The one owner of a review's scroll position. Files report into it, so a change in one of them never moves what the
 *  reader looks at. */
export interface ReadingHold {
  readonly view: Pick<DOMRect, "top" | "height">
  add(section: ReviewSection): () => void
  /** Notes what the reader looks at now. Call the answer after the page changed, to put it back at its place. `keep`
   *  is what to hold when the person just acted on it. */
  hold(keep?: HTMLElement): () => void
  /** Scrolls the least distance that shows all of `element`, for something that the person asked for. */
  reveal(element: HTMLElement): void
  /** Follows scrolls and size changes of the mounted elements, until the answer is called. */
  watch(onMeasure?: () => void): () => void
}

export function createReadingHold(scroller: () => HTMLElement, content: () => HTMLElement): ReadingHold {
  const sections = new Set<ReviewSection>()
  const viewport = createHeldViewport({ scroller, content, origin: () => undefined, following: () => false })
  const view = () => ({ top: scroller().getBoundingClientRect().top, height: scroller().clientHeight })
  const measure = () => { for (const section of sections) section.measure() }
  const inView = () => {
    const { top, height } = view()
    return [...sections].flatMap(section => [...section.landmarks()])
      .map(element => ({ element, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.bottom > top && box.top < top + height)
      .map(({ element, box }) => ({ element, top: box.top }))
  }
  return {
    get view() { return view() },
    add(section) {
      sections.add(section)
      return () => { sections.delete(section) }
    },
    hold(keep) {
      const seen = inView()
      const active = scroller().ownerDocument.activeElement
      // What the person acts on, then what has the focus, then the first line on the screen that is still there.
      const candidates = [...seen.filter(({ element }) => element === keep), ...seen.filter(({ element }) => element.contains(active)), ...seen]
      return () => {
        const kept = candidates.find(({ element }) => element.isConnected && element.getBoundingClientRect().height > 0)
        const moved = kept ? kept.element.getBoundingClientRect().top - kept.top : 0
        if (moved !== 0) viewport.scrollTo({ top: viewport.scrollTop + moved })
        measure()
      }
    },
    reveal(element) {
      const { top, height } = view()
      const box = element.getBoundingClientRect()
      const below = Math.min(box.bottom - (top + height), box.top - top)
      if (below > 0) viewport.land(viewport.scrollTop + below)
      measure()
    },
    watch(onMeasure) {
      const element = scroller()
      const update = () => { measure(); onMeasure?.() }
      const scrolled = () => { viewport.scrolled(); update() }
      const unwatch = viewport.watch(element, () => {})
      element.addEventListener("scroll", scrolled, { passive: true })
      const sizes = new (element.ownerDocument.defaultView ?? globalThis).ResizeObserver(update)
      sizes.observe(element)
      sizes.observe(content())
      return () => {
        unwatch()
        element.removeEventListener("scroll", scrolled)
        sizes.disconnect()
      }
    },
  }
}
