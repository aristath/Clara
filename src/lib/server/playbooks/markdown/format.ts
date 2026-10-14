import { validatePlaybookDefinition } from "../validation"
import { formatScalar } from "./frontmatter"
import type { Frontmatter, StepProps } from "./types"
import type { PlaybookDefinition, PlaybookStep } from "$lib/types/playbook"

function playbookFrontmatter(playbook: PlaybookDefinition): Frontmatter {
	const data: Frontmatter = {
		name: playbook.name,
		enabled: playbook.enabled,
		schedule: playbook.schedule,
	}
	if (playbook.description) data.description = playbook.description
	if (playbook.tags?.length) data.tags = playbook.tags.join(", ")
	if (playbook.runAs) data.runAs = playbook.runAs
	if (playbook.cwd) data.cwd = playbook.cwd
	if (playbook.statePath) data.statePath = playbook.statePath
	if (playbook.schedulePolicy?.staleAfterSeconds !== undefined)
		data.staleAfterSeconds = playbook.schedulePolicy.staleAfterSeconds
	if (playbook.schedulePolicy?.runWhen) data.runWhen = playbook.schedulePolicy.runWhen
	if (playbook.schedulePolicy?.priority !== undefined) data.priority = playbook.schedulePolicy.priority
	return data
}

function stepFrontmatter(step: PlaybookStep, parent?: string, branchValue?: "yes" | "no"): StepProps {
	const props: StepProps = { id: step.id }
	if (step.label) props.label = step.label
	if (parent) props.parent = parent
	if (branchValue) props.branch = branchValue
	if (step.dependsOn?.length) props.dependsOn = step.dependsOn.join(", ")
	if (step.timeout !== undefined) props.timeout = step.timeout
	if (step.resumePolicy) props.resumePolicy = step.resumePolicy
	if (step.idempotencyKey) props.idempotencyKey = step.idempotencyKey

	if (step.type === "prompt" || step.type === "magi" || step.type === "shell" || step.type === "tool") {
		props.type = step.type
		if ("outputType" in step.config && step.config.outputType) props.output = step.config.outputType
		if ("command" in step.config && step.config.cwd) props.cwd = step.config.cwd
		if ("tool" in step.config) props.tool = step.config.tool
		return props
	}

	props.type = step.type
	if (step.type === "condition") {
		props.question = step.question
	} else if (step.type === "loop") {
		if (step.stepId) props.stepId = step.stepId
		if (step.itemsFrom) props.itemsFrom = step.itemsFrom
		props.parseAs = step.parseAs
		if (step.concurrency !== undefined) props.concurrency = step.concurrency
	} else if (step.type === "until") {
		if (step.condition !== undefined) props.condition = step.condition
		if (step.stopStepId !== undefined) props.stopStepId = step.stopStepId
		if (step.stopPath !== undefined) props.stopPath = step.stopPath
		if (step.stopEquals !== undefined) props.stopEquals = step.stopEquals
		props.maxIterations = step.maxIterations
	}
	return props
}

function inlineStepBody(step: PlaybookStep): string[] {
	if (step.type === "prompt" || step.type === "magi") {
		return "prompt" in step.config && step.config.prompt ? ["", step.config.prompt] : []
	}
	if (step.type === "shell") {
		return "command" in step.config && step.config.command ? ["", "```bash", step.config.command, "```"] : []
	}
	if (step.type === "tool") {
		return "tool" in step.config && step.config.args
			? ["", "```json", JSON.stringify(step.config.args, null, 2), "```"]
			: []
	}
	return []
}

function writeStep(lines: string[], step: PlaybookStep, parent?: string, branchValue?: "yes" | "no"): void {
	lines.push("", "--- step")
	for (const [key, value] of Object.entries(stepFrontmatter(step, parent, branchValue))) {
		lines.push(`${key}: ${formatScalar(value)}`)
	}
	lines.push("---", ...inlineStepBody(step))

	if (step.type === "condition") {
		for (const child of step.yes) writeStep(lines, child, step.id, "yes")
		for (const child of step.no) writeStep(lines, child, step.id, "no")
	} else if (step.type === "loop" || step.type === "until") {
		for (const child of step.body) writeStep(lines, child, step.id)
	}
}

export function playbookToMarkdown(playbook: PlaybookDefinition): string {
	const normalized = validatePlaybookDefinition(playbook)
	const lines = [
		"---",
		...Object.entries(playbookFrontmatter(normalized)).map(([key, value]) => `${key}: ${formatScalar(value)}`),
		"---",
	]
	for (const step of normalized.steps) writeStep(lines, step)
	return `${lines.join("\n")}\n`
}
