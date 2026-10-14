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
