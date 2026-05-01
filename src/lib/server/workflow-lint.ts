import type { FlowStep, Workflow } from "$lib/types/workflow"
import type { Settings } from "./settings"

export interface WorkflowLintResult {
	ok: boolean
	errors: string[]
	warnings: string[]
}

export function lintWorkflow(workflow: Workflow, settings: Settings): WorkflowLintResult {
	const errors: string[] = []
	const warnings: string[] = []
	if (!settings.defaultModel) errors.push("No default model is configured.")
	if (workflow.steps.length === 0) warnings.push("Workflow has no steps.")
	walkSteps(workflow.steps, errors, warnings)
	return { ok: errors.length === 0, errors, warnings }
}

function walkSteps(steps: FlowStep[], errors: string[], warnings: string[], path = "steps"): void {
	steps.forEach((step, index) => {
		const here = `${path}[${index}] ${step.label || step.id}`
		if (step.type === "prompt" && !step.config.prompt.trim()) warnings.push(`${here}: prompt is empty.`)
		if (step.type === "magi" && !step.config.prompt.trim()) warnings.push(`${here}: MAGI prompt is empty.`)
		if (step.type === "condition" && !step.config.question.trim()) warnings.push(`${here}: condition question is empty.`)
		if (step.type === "shell" && !step.config.command.trim()) warnings.push(`${here}: shell command is empty.`)
		if (step.type === "loop") {
			if (step.body.length === 0) warnings.push(`${here}: loop body is empty.`)
			walkSteps(step.body, errors, warnings, `${path}[${index}].body`)
		}
		if (step.type === "until") {
			if (!step.config.condition.trim()) warnings.push(`${here}: until condition is empty.`)
			if (step.body.length === 0) warnings.push(`${here}: until body is empty.`)
			walkSteps(step.body, errors, warnings, `${path}[${index}].body`)
		}
		if (step.type === "condition") {
			if (step.yes.length === 0) warnings.push(`${here}: yes branch is empty.`)
			if (step.no.length === 0) warnings.push(`${here}: no branch is empty.`)
			walkSteps(step.yes, errors, warnings, `${path}[${index}].yes`)
			walkSteps(step.no, errors, warnings, `${path}[${index}].no`)
		}
	})
}
