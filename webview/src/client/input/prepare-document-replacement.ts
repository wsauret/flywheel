import { fetchSuccessor } from "./fetch-successor.js"

/** Resolves the successor document and its entry assets without touching live owners. */
export async function prepareDocumentReplacement(url: string, signal: AbortSignal, progress: () => void): Promise<void> {
  const document = await fetchSuccessor(url, { cache: "reload" }, signal, progress)
  const page = new DOMParser().parseFromString(await document.body.text(), "text/html")
  if (!page.querySelector("#root[data-client-identity]")) throw new Error("The successor client is not ready")
  const assets = [
    ...[...page.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')].map((script) => script.getAttribute("src")),
    ...[...page.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]')].map((link) => link.getAttribute("href")),
  ]
  await Promise.all(assets.map(async (asset) => {
    if (asset !== null) await fetchSuccessor(new URL(asset, document.url || url), { cache: "reload" }, signal, progress)
  }))
}
