import { createHash } from "node:crypto"
import type { TaskDefinition } from "$lib/types/task"
import { validateTaskDefinition } from "./validation"

export function taskContentHash(task: TaskDefinition): string {
	const normalized = validateTaskDefinition(task)
	const digest = createHash("sha256")
		.update(JSON.stringify(normalized))
		.digest("hex")
	return `sha256:${digest}`
}
