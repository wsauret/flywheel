import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { normalizeProviderAttemptFailure } from "../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js"
import { createOpenAiImageClient } from "../../../../../src/orchestration/modules/provider-openai-api/image-client.js"
import { fakeFetch } from "../../../../helpers/fake-fetch.js"
import { twoColorPng } from "../../../../helpers/image.js"

const data = twoColorPng(4, 2)
const signal = new AbortController().signal

/** The client on a stand-in for the images endpoint, whose replies have the shape observed on 2026-12-21. No price
 *  page is read, so every price is unknown. `requests` leaves out the client library's own probe of `fetch`. */
function client(reply: () => Response | Promise<Response>) {
  const requests: Request[] = []
  const images = createOpenAiImageClient(Redacted.make("sk-test"), "gpt-image-2", {
    fetch: fakeFetch(async (input, init) => {
      const request = new Request(input, init)
      if (request.url.startsWith("https:")) requests.push(request)
      return reply()
    }),
    refreshRates: async () => {},
  })
  return { images, requests }
}

describe("the OpenAI image client", () => {
  test("generates from a prompt and reads the picture with its usage", async () => {
    const { images, requests } = client(() => Response.json({
      data: [{ b64_json: data }], size: "1024x1024",
      usage: { input_tokens: 12, output_tokens: 196, input_tokens_details: { image_tokens: 0, text_tokens: 12 } },
    }))
    const image = await images.generate({ prompt: "a harbor", references: [], size: { width: 1024, height: 1024 } }, signal)
    expect(image.png.toString("base64")).toBe(data)
    expect(image.usage).toMatchObject({ inputTokens: 12, outputTokens: 196 })
    expect(requests.map(({ url }) => url)).toEqual(["https://api.openai.com/v1/images/generations"])
    expect(await requests[0]?.json()).toEqual({ model: "gpt-image-2", prompt: "a harbor", size: "1024x1024" })
  })

  test("sends references as image files of one edit, and leaves unreported usage out", async () => {
    const { images, requests } = client(() => Response.json({ data: [{ b64_json: data }] }))
    const image = await images.generate({ prompt: "a harbor", references: [{ mediaType: "image/png", data }, { mediaType: "image/webp", data }] }, signal)
    expect(image.usage).toBeUndefined()
    expect(requests.map(({ url }) => url)).toEqual(["https://api.openai.com/v1/images/edits"])
    const form = await requests[0]?.formData()
    expect(form?.getAll("image[]").map((part) => part instanceof File ? part.type : part)).toEqual(["image/png", "image/webp"])
    expect(form?.has("size")).toBe(false)
  })

  test("a connection that never opened is a failure that another account can answer", async () => {
    const { images } = client(() => Promise.reject(Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED" })))
    const error = await images.generate({ prompt: "a harbor", references: [] }, signal).catch((cause: unknown) => cause)
    expect(normalizeProviderAttemptFailure(error).failure._tag).toBe("TransientNetworkFailure")
  })

  test("rejects a reply without a picture, and never sends a failed request again", async () => {
    for (const reply of [() => Response.json({ data: [] }), () => Response.json({ data: [{ b64_json: btoa("not a picture") }] }), () => Response.json({ error: { message: "busy" } }, { status: 503 })]) {
      const { images, requests } = client(reply)
      await expect(images.generate({ prompt: "a harbor", references: [] }, signal)).rejects.toThrow()
      expect(requests).toHaveLength(1)
    }
  })
})
