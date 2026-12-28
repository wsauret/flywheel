// The script of the account hub's page. The service decides what the page shows
// and what it asks for next (`HubView` in hub.ts). This script holds the
// browser's key, asks with it, and puts each answer in place.

const KEY = "flywheel.hub.key.v1"
const main = document.querySelector("main")
const usage = document.querySelector("#usage").innerHTML
const away = document.querySelector("#away").innerHTML

let heldKey
let latest = 0
let timer

/** The key this page asks with. Privacy settings can deny the storage, and the
 *  key then lasts as long as the page. */
const storedKey = () => {
  try {
    return localStorage.getItem(KEY) ?? heldKey
  } catch {
    return heldKey
  }
}

const keepKey = (key) => {
  heldKey = key
  try {
    localStorage.setItem(KEY, key)
  } catch {
    // This page still holds the key.
  }
}

/** Every request is a POST, because a browser names the page's origin in it. */
const post = (path, credential) => fetch(path, { method: "POST", headers: { Authorization: `Bearer ${credential}` } })

/** Changes `shown` into `wanted` and keeps each node that both hold, so a
 *  control keeps its focus and its hover. A list keeps the order of its ids. */
const settle = (shown, wanted) => {
  if (shown.isEqualNode(wanted)) return
  if (shown.nodeName !== wanted.nodeName || shown.nodeType !== Node.ELEMENT_NODE) {
    shown.replaceWith(wanted)
    return
  }
  for (const name of shown.getAttributeNames()) if (!wanted.hasAttribute(name)) shown.removeAttribute(name)
  for (const { name, value } of wanted.attributes) if (shown.getAttribute(name) !== value) shown.setAttribute(name, value)
  const children = [...wanted.childNodes]
  const ids = new Set(children.map((child) => child.id))
  for (const gone of [...shown.children].filter((child) => !ids.has(child.id))) gone.remove()
  for (const [index, child] of children.entries()) {
    const current = shown.childNodes[index]
    if (current === undefined) shown.append(child)
    else if (current.id !== child.id) current.before(child)
    else settle(current, child)
  }
  while (shown.childNodes.length > children.length) shown.lastChild.remove()
}

const place = (title, body) => {
  document.title = title
  const wanted = main.cloneNode(false)
  wanted.innerHTML = body
  settle(main, wanted)
}

/** Asks for the view at `path`, shows it, and follows it. `chosen` says that a
 *  person chose the project here, so Back returns to the list. A request that
 *  gets no answer is followed by `retry` until the service answers. */
const show = async (path, chosen, retry = path) => {
  latest += 1
  const turn = latest
  clearTimeout(timer)
  const follow = (next) => { timer = setTimeout(() => show(next, chosen), 1_000) }
  const key = storedKey()
  if (key === undefined) {
    place("Flywheel", usage)
    return
  }
  let answer
  try {
    const response = await post(path, key)
    if (response.ok) answer = { view: await response.json() }
    else if (response.status === 403) answer = { refused: true }
  } catch {
    // The service is away, which no answer states below.
  }
  if (turn !== latest) return
  if (answer === undefined) {
    place("Flywheel", away)
    follow(retry)
  } else if (answer.refused) {
    place("Flywheel", usage)
  } else if (answer.view.link !== undefined) {
    if (chosen) location.assign(answer.view.link)
    else location.replace(answer.view.link)
  } else {
    place(answer.view.title, answer.view.body)
    if (answer.view.next !== undefined) follow(answer.view.next)
  }
}

/** Exchanges the code of the link that opened the page, when it carries one. A
 *  code that no longer works changes nothing for a browser that holds the key. */
const enter = async () => {
  const code = new URLSearchParams(location.hash.slice(1)).get("code")
  history.replaceState(null, "", "/")
  if (code !== null) {
    try {
      const response = await post("/key", code)
      if (response.ok) keepKey(await response.text())
    } catch {
      // The request that follows shows that the service is away.
    }
  }
  await show("/projects", false)
}

main.addEventListener("click", (event) => {
  const button = event.target.closest("button")
  if (button !== null) show(button.value, true, "/projects?notice=stale")
  // A copied link stays project-only. A choice here gets a fresh handoff.
  else if (event.target.closest("a") && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
    event.preventDefault()
    show(`/projects/${encodeURIComponent(event.target.closest("li").id)}`, true)
  }
})
// A link opened in a tab that already shows the page changes only the fragment.
addEventListener("hashchange", enter)
addEventListener("pageshow", (event) => { if (event.persisted) enter() })
enter()
