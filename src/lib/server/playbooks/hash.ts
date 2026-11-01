import { createHash } from "node:crypto"
import type { PlaybookDefinition } from "$lib/types/playbook"
import { validatePlaybookDefinition } from "./validation"
import { definitionQuery } from "./definition-engine"

export function playbookContentHash(playbook: PlaybookDefinition): string {
	const normalized = validatePlaybookDefinition(playbook)
	const executionContent = {
		id: normalized.id,
		cwd: normalized.cwd,
		steps: normalized.steps,
		...(normalized.runAs === "caller" ? { runAs: normalized.runAs } : {}),
		...(normalized.verbatimInputs?.length ? { verbatimInputs: [...normalized.verbatimInputs].sort() } : {}),
		...(normalized.playbookDir
			? { sources: definitionQuery<[string, string][]>("sourceHashes", [normalized.playbookDir]) }
			: {}),
	}
	const digest = createHash("sha256").update(JSON.stringify(executionContent)).digest("hex")
	return `sha256:${digest}`
}
