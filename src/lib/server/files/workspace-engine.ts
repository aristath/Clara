import { join } from "node:path"
import { appRoot } from "../core/app-root.ts"
import { createGoQuery } from "../core/go-engine.ts"

export const workspaceQuery = createGoQuery(
	() => join(appRoot(), ".bin", "workspace-files"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)
