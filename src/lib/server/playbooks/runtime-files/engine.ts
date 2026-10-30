import { join } from "node:path"
import { appRoot } from "../../core/app-root"
import { createGoQuery } from "../../core/go-engine"

export const playbookQuery = createGoQuery(
	() => join(appRoot(), ".bin", "playbook-runtime"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)
