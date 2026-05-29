import { validateTaskDefinition } from "../validation"
import { formatScalar } from "./frontmatter"
import type { Frontmatter, StepProps } from "./types"
import type { TaskDefinition, TaskStep } from "$lib/types/task"

function taskFrontmatter(task: TaskDefinition): Frontmatter {
	const data: Frontmatter = {
		name: task.name,
		enabled: task.enabled,
		schedule: task.schedule,
	}
	if (task.description) data.description = task.description
	if (task.tags?.length) data.tags = task.tags.join(", ")
	if (task.cwd) data.cwd = task.cwd
	if (task.statePath) data.statePath = task.statePath
	if (task.schedulePolicy?.staleAfterSeconds !== undefined) data.staleAfterSeconds = task.schedulePolicy.staleAfterSeconds
	if (task.schedulePolicy?.runWhen) data.runWhen = task.schedulePolicy.runWhen
	if (task.schedulePolicy?.priority !== undefined) data.priority = task.schedulePolicy.priority
	return data
}

function stepFrontmatter(step: TaskStep, parent?: string, branchValue?: "yes" | "no"): StepProps {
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

function inlineStepBody(step: TaskStep): string[] {
	if (step.type === "prompt" || step.type === "magi") {
		return "prompt" in step.config && step.config.prompt ? ["", step.config.prompt] : []
	}
	if (step.type === "shell") {
		return "command" in step.config && step.config.command
			? ["", "```bash", step.config.command, "```"]
			: []
	}
	if (step.type === "tool") {
		return "tool" in step.config && step.config.args
			? ["", "```json", JSON.stringify(step.config.args, null, 2), "```"]
			: []
	}
	return []
}

function writeStep(lines: string[], step: TaskStep, parent?: string, branchValue?: "yes" | "no"): void {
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

export function taskToMarkdown(task: TaskDefinition): string {
	const normalized = validateTaskDefinition(task)
	const lines = [
		"---",
		...Object.entries(taskFrontmatter(normalized)).map(([key, value]) => `${key}: ${formatScalar(value)}`),
		"---",
	]
	for (const step of normalized.steps) writeStep(lines, step)
	return `${lines.join("\n")}\n`
}
