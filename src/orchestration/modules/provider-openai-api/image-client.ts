import { Option, Redacted, Schema } from "effect";
import OpenAI, { toFile } from "openai";
import { currentOpenAiImagePricing, openAiImagePrice, refreshOpenAiStandardPricing } from "../../../infra/providers/llm/models/openai-pricing.js";
import { providerRequestHeaders } from "../../../infra/providers/llm/provider-request-identity.js";
import { classifyOpenAIStreamError } from "../../agent-runtime/llm/adapters/openai/openai-helpers.js";
import { pngSize, type GeneratedImage, type ImageClient, type ImageRequest } from "../../agent-runtime/llm/routing/image-route.js";

const Tokens = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const decodeReply = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.NonEmptyArray(Schema.Struct({ b64_json: Schema.NonEmptyString })) }));
const decodeUsage = Schema.decodeUnknownOption(Schema.Struct({
  input_tokens: Tokens,
  output_tokens: Tokens,
  input_tokens_details: Schema.Struct({ image_tokens: Tokens, text_tokens: Tokens }),
}));

/** The images endpoint of the OpenAI API on one key. References make the request an edit, which is how the endpoint
 *  takes pictures. */
export function createOpenAiImageClient(apiKey: Redacted.Redacted<string>, model: string, { refreshRates = refreshOpenAiStandardPricing, ...transport }: { readonly fetch?: typeof fetch; readonly refreshRates?: () => Promise<void> } = {}): ImageClient {
  // The admission walk owns every retry, and a second attempt could make and charge a second picture.
  const client = new OpenAI({ apiKey: Redacted.value(apiKey), maxRetries: 0, ...transport });

  async function send({ prompt, references, size }: ImageRequest, signal: AbortSignal): Promise<OpenAI.ImagesResponse> {
    const params = { model, prompt, ...(size === undefined ? {} : { size: `${size.width}x${size.height}` }) };
    const options = { signal, headers: await providerRequestHeaders() };
    if (references.length === 0) return client.images.generate(params, options);
    const image = await Promise.all(references.map(({ data, mediaType }, index) =>
      toFile(Buffer.from(data, "base64"), `reference-${index + 1}.${mediaType.replace(/^image\//, "")}`, { type: mediaType })));
    return client.images.edit({ ...params, image }, options);
  }

  return {
    async generate(request, signal): Promise<GeneratedImage> {
      // The rates arrive while the service draws. A refresh never rejects, and it ends on its own deadline.
      const rates = refreshRates();
      const reply = await send(request, signal).catch(classifyOpenAIStreamError);
      const png = Option.map(decodeReply(reply), ({ data }) => Buffer.from(data[0].b64_json, "base64"));
      if (Option.isNone(png) || pngSize(png.value) === undefined) throw new Error("The image service sent a reply that holds no readable picture");
      const usage = decodeUsage(reply.usage);
      if (Option.isNone(usage)) return { png: png.value };
      const { input_tokens, output_tokens, input_tokens_details: input } = usage.value;
      await rates;
      return { png: png.value, usage: {
        inputTokens: input_tokens,
        outputTokens: output_tokens,
        price: openAiImagePrice(model, { textInput: input.text_tokens, imageInput: input.image_tokens, imageOutput: output_tokens }, currentOpenAiImagePricing()),
      } };
    },
  };
}
