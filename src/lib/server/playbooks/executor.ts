import { assertInnerPlaybookAllowed } from "../inner-voice/playbook-policy"
import {
	executeExecutionTarget,
	type ExecutionEvent,
	type ExecutionOptions,
	type ExecutionStep,
	type ExecutionTarget,
	type PlaybookExecutionResumeState,
} from "./execution-engine"
import type { Settings } from "$lib/types/settings"
import type { RunLogger } from "../observability/run-logs"
import type { PlaybookDefinition, PlaybookStep } from "$lib/types/playbook"

function orderedSteps(steps: PlaybookStep[]): PlaybookStep[] {
	const pending = [...steps]
	const ordered: PlaybookStep[] = []
	const localIds = new Set(steps.map((step) => step.id))
	const emitted = new Set<string>()

	while (pending.length > 0) {
		const index = pending.findIndex((step) =>
			(step.dependsOn ?? []).every((dependency) => !localIds.has(dependency) || emitted.has(dependency)),
		)
		if (index < 0) return steps
		const [step] = pending.splice(index, 1)
		ordered.push(step)
		emitted.add(step.id)
	}

	return ordered
}

function executionStepBase(step: PlaybookStep, fallbackLabel: string): Pick<ExecutionStep, "id" | "label" | "timeout"> {
	return {
		id: step.id,
		label: step.label ?? fallbackLabel,
		...((step.timeout ?? 0) > 0 ? { timeout: step.timeout } : {}),
		...(step.resumePolicy ? { resumePolicy: step.resumePolicy } : {}),
		...(step.idempotencyKey ? { idempotencyKey: step.idempotencyKey } : {}),
	}
}

function playbookStepToExecutionStep(step: PlaybookStep): ExecutionStep {
	if (step.type === "prompt" || step.type === "magi") {
		if (!("prompt" in step.config)) throw new Error(`Playbook step "${step.id}" has invalid prompt config`)
		const config: Extract<ExecutionStep, { type: "prompt" | "magi" }>["config"] = {
			prompt: step.config.prompt,
		}
		if (step.config.outputType) config.outputType = step.config.outputType
		return { type: step.type, ...executionStepBase(step, step.label ?? step.id), config }
	}

	if (step.type === "shell") {
		if (!("command" in step.config)) throw new Error(`Playbook step "${step.id}" has invalid shell config`)
		const config: Extract<ExecutionStep, { type: "shell" }>["config"] = {
			command: step.config.command,
		}
		if (step.config.cwd) config.cwd = step.config.cwd
		if (step.config.outputType) config.outputType = step.config.outputType
		if ((step.timeout ?? 0) > 0) config.timeout = step.timeout
		return { type: "shell", ...executionStepBase(step, step.label ?? step.id), config }
	}

	if (step.type === "tool") {
		if (!("tool" in step.config)) throw new Error(`Playbook step "${step.id}" has invalid tool config`)
		const config: Extract<ExecutionStep, { type: "tool" }>["config"] = {
			tool: step.config.tool,
		}
		if (step.config.args) config.args = step.config.args
		if (step.config.outputType) config.outputType = step.config.outputType
		return { type: "tool", ...executionStepBase(step, step.label ?? step.id), config }
	}

	if (step.type === "orchestrator") {
		const config: Extract<ExecutionStep, { type: "orchestrator" }>["config"] = {
			file: step.file,
		}
		return { type: "orchestrator", ...executionStepBase(step, step.label ?? step.id), config }
	}

	if (step.type === "condition") {
		return {
			type: "condition",
			...executionStepBase(step, step.label ?? step.id),
			config: { question: step.question },
			yes: playbookStepsToExecutionSteps(step.yes),
			no: playbookStepsToExecutionSteps(step.no),
		}
	}

	if (step.type === "loop") {
		const config: Extract<ExecutionStep, { type: "loop" }>["config"] = {
			parseAs: step.parseAs,
			...(step.stepId ? { stepId: step.stepId } : {}),
			...(step.itemsFrom ? { itemsFrom: step.itemsFrom } : {}),
			...(step.concurrency ? { concurrency: step.concurrency } : {}),
		}
		return {
			type: "loop",
			...executionStepBase(step, step.label ?? step.id),
			config,
			body: playbookStepsToExecutionSteps(step.body),
		}
	}

	if (step.type === "until") {
		return {
			type: "until",
			...executionStepBase(step, step.label ?? step.id),
			config: {
				...(step.condition !== undefined ? { condition: step.condition } : {}),
				...(step.stopStepId !== undefined ? { stopStepId: step.stopStepId } : {}),
				...(step.stopPath !== undefined ? { stopPath: step.stopPath } : {}),
				...(step.stopEquals !== undefined ? { stopEquals: step.stopEquals } : {}),
				maxIterations: step.maxIterations,
			},
			body: playbookStepsToExecutionSteps(step.body),
		}
	}

	throw new Error(`Unsupported playbook step type: ${String((step as PlaybookStep).type)}`)
}

function playbookStepsToExecutionSteps(steps: PlaybookStep[]): ExecutionStep[] {
	return orderedSteps(steps).map((step) => playbookStepToExecutionStep(step))
}

export function playbookToExecutionTarget(playbook: PlaybookDefinition): ExecutionTarget {
	return {
		id: playbook.id,
		name: playbook.name,
		...(playbook.cwd ? { cwd: playbook.cwd } : {}),
		...(playbook.statePath ? { statePath: playbook.statePath } : {}),
		...(playbook.playbookDir ? { playbookDir: playbook.playbookDir } : {}),
		steps: playbookStepsToExecutionSteps(playbook.steps),
	}
}

export async function* executePlaybook(
	playbook: PlaybookDefinition,
	settings: Settings,
	signal?: AbortSignal,
	logger?: RunLogger,
	initialOutputs?: Record<string, string>,
	reasoningEffort?: string | null,
	resume?: PlaybookExecutionResumeState,
	options?: ExecutionOptions,
): AsyncGenerator<ExecutionEvent> {
	assertInnerPlaybookAllowed(playbook, options?.toolPermissionScope)
	yield* executeExecutionTarget(
		playbookToExecutionTarget(playbook),
		settings,
		signal,
		logger,
		initialOutputs,
		reasoningEffort,
		resume,
		options,
	)
}
