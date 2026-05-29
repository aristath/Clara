import { createHash } from "node:crypto"
import type { TaskDefinition } from "$lib/types/task"
import { validateTaskDefinition } from "./validation"

export function taskContentHash(task: TaskDefinition): string {
	const normalized = validateTaskDefinition(task)
	const executionContent = {
		id: normalized.id,
		cwd: normalized.cwd,
		steps: normalized.steps,
	}
	const digest = createHash("sha256")
		.update(JSON.stringify(executionContent))
		.digest("hex")
	return `sha256:${digest}`
}
