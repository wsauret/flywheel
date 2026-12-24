import { serveMethods } from "../../process/workers/worker-methods.js"
import { createFoldCacheFile } from "./projection-fold-file.js"

serveMethods(createFoldCacheFile)
