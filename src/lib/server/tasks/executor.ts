import {
	executeExecutionTarget,
	type ExecutionEvent,
	type ExecutionOptions,
	type ExecutionStep,
	type ExecutionTarget,
	type TaskExecutionResumeState,
} from "./execution-engine"
import type { Settings } from "$lib/types/settings"
import type { RunLogger } from "../observability/run-logs"
import type {
	TaskDefinition,
	TaskStep,
} from "$lib/types/task"
import type { RunMode } from "$lib/run-mode"

function orderedSteps(steps: TaskStep[]): TaskStep[] {
	const pending = [...steps]
	const ordered: TaskStep[] = []
	const localIds = new Set(steps.map((step) => step.id))
	const emitted = new Set<string>()

	while (pending.length > 0) {
		const index = pending.findIndex((step) =>
			(step.dependsOn ?? []).every((dependency) => !localIds.has(dependency) || emitted.has(dependency))
		)
		if (index < 0) return steps
		const [step] = pending.splice(index, 1)
		ordered.push(step)
		emitted.add(step.id)
	}

	return ordered
}

function executionStepBase(
	step: TaskStep,
	fallbackLabel: string,
): Pick<ExecutionStep, "id" | "label" | "timeout"> {
	return {
		id: step.id,
		label: step.label ?? fallbackLabel,
		...((step.timeout ?? 0) > 0 ? { timeout: step.timeout } : {}),
		...(step.resumePolicy ? { resumePolicy: step.resumePolicy } : {}),
		...(step.idempotencyKey ? { idempotencyKey: step.idempotencyKey } : {}),
	}
}

function taskStepToExecutionStep(step: TaskStep): ExecutionStep {
	if (step.type === "prompt" || step.type === "magi") {
		if (!("prompt" in step.config)) throw new Error(`Task step "${step.id}" has invalid prompt config`)
		const config: Extract<ExecutionStep, { type: "prompt" | "magi" }>["config"] = {
			prompt: step.config.prompt,
		}
		if (step.config.outputType) config.outputType = step.config.outputType
		return { type: step.type, ...executionStepBase(step, step.label ?? step.id), config } as ExecutionStep
	}

	if (step.type === "shell") {
		if (!("command" in step.config)) throw new Error(`Task step "${step.id}" has invalid shell config`)
		const config: Extract<ExecutionStep, { type: "shell" }>["config"] = {
			command: step.config.command,
		}
		if (step.config.cwd) config.cwd = step.config.cwd
		if (step.config.outputType) config.outputType = step.config.outputType
		if ((step.timeout ?? 0) > 0) config.timeout = step.timeout
		return { type: "shell", ...executionStepBase(step, step.label ?? step.id), config }
	}

	if (step.type === "tool") {
		if (!("tool" in step.config)) throw new Error(`Task step "${step.id}" has invalid tool config`)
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
			yes: taskStepsToExecutionSteps(step.yes),
			no: taskStepsToExecutionSteps(step.no),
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
			body: taskStepsToExecutionSteps(step.body),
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
			body: taskStepsToExecutionSteps(step.body),
		}
	}

	throw new Error(`Unsupported task step type: ${step.type}`)
}

function taskStepsToExecutionSteps(steps: TaskStep[]): ExecutionStep[] {
	return orderedSteps(steps).map((step) => taskStepToExecutionStep(step))
}

export function taskToExecutionTarget(task: TaskDefinition): ExecutionTarget {
	return {
		id: task.id,
		name: task.name,
		...(task.cwd ? { cwd: task.cwd } : {}),
		...(task.statePath ? { statePath: task.statePath } : {}),
		...(task.taskDir ? { taskDir: task.taskDir } : {}),
		steps: taskStepsToExecutionSteps(task.steps),
	}
}

export async function* executeTask(
	task: TaskDefinition,
	settings: Settings,
	signal?: AbortSignal,
	logger?: RunLogger,
	initialOutputs?: Record<string, string>,
	runMode: RunMode = "balanced",
	resume?: TaskExecutionResumeState,
	options?: ExecutionOptions,
): AsyncGenerator<ExecutionEvent> {
	yield* executeExecutionTarget(
		taskToExecutionTarget(task),
		settings,
		signal,
		logger,
		initialOutputs,
		runMode,
		resume,
		options,
	)
}
