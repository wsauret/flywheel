import { fileURLToPath } from "node:url"
import { moduleRuntimeHandle } from "../../../infra/definitions/modules/module-runtime.js"
import type { ModuleRuntimeServices } from "../../agent-runtime/request/module-services/module-runtime-services.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import type { ToolDeclaration } from "../../module-contract/module-seams.js"
import { createImageGeneration } from "./image-requests.js"
import { createGenerateImageTool, generateImageDefinition } from "./tool.js"

const imageRuntime = moduleRuntimeHandle<Pick<ModuleRuntimeServices, "accountRequests" | "auxiliaryRequestAudit" | "usageSettlement">>("image-generation")

const generateImage = {
  category: "opt-in",
  action: generateImageDefinition.action,
  cloneInheritance: "inherit",
  learningReviewExecutable: false,
  semanticBundle: null,
  personaBaseline: false,
  registryOrder: 26,
  shortForm: { trees: "always", summary: "Make one picture with an image model and save it as a new PNG file, when the person asked for pictures." },
  registrations: {
    generate_image: {
      capabilities: ["image-generation"],
      create: ({ kernel, modules }) => {
        const unusable = (reason: string) => ({ unusable: { tool: generateImageDefinition, reason } })
        if (kernel.readOnly) return unusable("read-only agents cannot save pictures")
        const runtime = modules.get(imageRuntime)
        if (!runtime) return unusable("no image generation runtime available")
        const images = createImageGeneration({
          accounts: runtime.accountRequests(kernel.moduleSnapshot, kernel.runtimeConfig),
          audit: runtime.auxiliaryRequestAudit,
          usage: runtime.usageSettlement,
        })
        const standing = images.standing()
        if (standing.kind === "unavailable") return unusable(standing.reason)
        return { tool: createGenerateImageTool({ images, limits: standing.limits }) }
      },
    },
  },
} as const satisfies ToolDeclaration<"image-generation">

export const imageGenerationModule = {
  id: "image-generation",
  dependencies: [],
  headless: { order: 3 },
  runtime: { handle: imageRuntime, create: ({ accountRequests, auxiliaryRequestAudit, usageSettlement }) => ({ accountRequests, auxiliaryRequestAudit, usageSettlement }) },
  contributions: [
    { domain: "tools", id: "generate_image", value: { kind: "tool", name: "generate_image", declaration: generateImage } },
    { domain: "definitions", id: "image-generation", value: { kind: "bundle", root: fileURLToPath(new URL("definitions", import.meta.url)) } },
    { domain: "settings", id: "image-generation", value: {
      control: "binary", topic: "Tools & permissions", shortcutRank: 165, label: "Image generation",
      description: "Agents can make pictures with your model accounts\nand save them as files. Prompts and reference pictures\ngo to the provider that makes the picture.",
    } },
  ],
} as const satisfies FirstPartyModule
