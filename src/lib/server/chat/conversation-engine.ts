import { join } from "node:path"
import { appRoot } from "../core/app-root.ts"
import { createGoQuery } from "../core/go-engine.ts"

export const conversationQuery = createGoQuery(
	() => join(appRoot(), ".bin", "conversations"),
	() => join(appRoot(), "scripts", "go-engine-worker.mjs"),
)
