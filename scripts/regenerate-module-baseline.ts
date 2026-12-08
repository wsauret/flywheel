// Rewrites tests/fixtures/modules/baseline.json, which
// tests/unit/infra/module-regression.test.ts compares byte for byte.
// A standalone process: it loads both module registries before anything reads the catalog.
import "./shipped-modules.js"
import { resolve } from "node:path"
import { generateCapabilityModuleBaseline } from "../tests/unit/infra/module-baseline-generator.js"

await Bun.write(resolve(import.meta.dir, "../tests/fixtures/modules/baseline.json"), await generateCapabilityModuleBaseline())
