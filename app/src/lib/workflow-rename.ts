import type { FlowStep } from "$lib/types/workflow"

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Rename a step's id throughout a workflow tree, rewriting any
 * `{{old.output}}` template references in prompts, conditions, and
 * loop source-step bindings. Preserves all other config fields
 * (databases, outputType, concurrency, maxIterations, etc.).
 */
export function renameStepId(haystack: FlowStep[], oldId: string, newId: string): FlowStep[] {
	const refRe = new RegExp(`\\{\\{${escapeRegex(oldId)}\\.output\\}\\}`, "g")
	const replaceRef = (text: string) => text.replace(refRe, `{{${newId}.output}}`)

	return haystack.map((s): FlowStep => {
		const id = s.id === oldId ? newId : s.id

		if (s.type === "prompt") {
			return { ...s, id, config: { ...s.config, prompt: replaceRef(s.config.prompt) } }
		}
		if (s.type === "magi") {
			return { ...s, id, config: { ...s.config, prompt: replaceRef(s.config.prompt) } }
		}
		if (s.type === "condition") {
			return {
				...s,
				id,
				config: { ...s.config, question: replaceRef(s.config.question) },
				yes: renameStepId(s.yes, oldId, newId),
				no: renameStepId(s.no, oldId, newId),
			}
		}
		if (s.type === "loop") {
			return {
				...s,
				id,
				config: {
					...s.config,
					stepId: s.config.stepId === oldId ? newId : s.config.stepId,
				},
				body: renameStepId(s.body, oldId, newId),
			}
		}
		if (s.type === "shell") {
			return {
				...s,
				id,
				config: {
					...s.config,
					command: replaceRef(s.config.command),
					cwd: s.config.cwd ? replaceRef(s.config.cwd) : s.config.cwd,
				},
			}
		}
		// until
		return {
			...s,
			id,
			config: { ...s.config, condition: replaceRef(s.config.condition) },
			body: renameStepId(s.body, oldId, newId),
		}
	})
}
