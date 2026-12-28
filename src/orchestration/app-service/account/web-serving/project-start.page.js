// A navigation, even after a successful probe, can reach a different lane.
// Fetch the document itself, leaving the session URL and private fragment intact.
const path = document.currentScript.dataset.start
const advance = async () => {
  const response = await fetch(path, { method: "POST", redirect: "error" }).catch(() => undefined)
  if (response?.status === 204) {
    setTimeout(advance, 1_000)
    return
  }
  if (!response?.headers.get("Content-Type")?.startsWith("text/html")) {
    const status = document.querySelector('[role="status"] p')
    document.querySelector(".brand-mark").classList.remove("brand-mark")
    status.parentElement.removeAttribute("aria-label")
    const open = document.createElement("button")
    open.textContent = "Open here"
    open.addEventListener("click", () => location.reload())
    status.replaceChildren("This lane no longer answers at this address. ", open)
    return
  }
  const page = new DOMParser().parseFromString(await response.text(), "text/html")
  document.documentElement.replaceWith(page.documentElement)
  // Parsed scripts are inert. Start the bundled client after its root exists.
  const module = document.querySelector('script[type="module"][src]')
  if (module) {
    const script = document.createElement("script")
    script.type = "module"
    script.src = module.src
    module.replaceWith(script)
  }
}

setTimeout(advance, 1_000)
