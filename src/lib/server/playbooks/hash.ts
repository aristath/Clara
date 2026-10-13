import { createHash } from "node:crypto"
import type { PlaybookDefinition } from "$lib/types/playbook"
import { validatePlaybookDefinition } from "./validation"

export function playbookContentHash(playbook: PlaybookDefinition): string {
	const normalized = validatePlaybookDefinition(playbook)
	const executionContent = {
		id: normalized.id,
		cwd: normalized.cwd,
		steps: normalized.steps,
	}
	const digest = createHash("sha256").update(JSON.stringify(executionContent)).digest("hex")
	return `sha256:${digest}`
}

/** Compare pre-rename runs against the equivalent old definition shape, without skipping edit detection. */
export function legacyPlaybookContentHash(playbook: PlaybookDefinition): string {
	const normalized = validatePlaybookDefinition(playbook)
	const previous = (value: unknown): unknown => {
		if (typeof value === "string")
			return value.replace(/\/playbooks(?=\/|$)/g, "/tasks").replace(/\{\{playbook-id\}\}/g, "{{task-id}}")
		if (Array.isArray(value)) return value.map(previous)
		if (value !== null && typeof value === "object")
			return Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [
					key,
					key === "file" && entry === "playbook.js" ? "task.js" : previous(entry),
				]),
			)
		return value
	}
	const executionContent = { id: normalized.id, cwd: previous(normalized.cwd), steps: previous(normalized.steps) }
	return `sha256:${createHash("sha256").update(JSON.stringify(executionContent)).digest("hex")}`
}
