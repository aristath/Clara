import {
	executeExecutionTarget,
	type ExecutionEvent,
	type ExecutionStep,
	type ExecutionTarget,
	type PipelineExecutionResolver,
} from "./executor"
import type { Settings } from "./settings"
import type { RunLogger } from "./run-log"
import {
	getPipelineByName,
	type DefinitionStoreOptions,
} from "./task-pipelines"
import { enqueuePipelineRun } from "./pipeline-queue"
import type {
	PipelineDefinition,
	PipelineStep,
	PipelineTaskStep,
	TaskDefinition,
} from "$lib/types/task-pipeline"
import type { RunMode } from "$lib/run-mode"

function isTaskStep(step: PipelineStep): step is PipelineTaskStep {
	return !step.type || step.type === "task"
}

function orderedSteps(steps: PipelineStep[]): PipelineStep[] {
	const pending = [...steps]
	const ordered: PipelineStep[] = []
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

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function jsonReferenceForInput(value: string): string | null {
	const output = value.match(/^\{\{\s*([\w-]+)\.output\s*\}\}$/)
	if (output) return `{{${output[1]}.json}}`
	const outputField = value.match(/^\{\{\s*([\w-]+)\.([\w-]+)\s*\}\}$/)
	if (outputField && outputField[1] !== "item" && outputField[1] !== "outer") {
		return `{{${outputField[1]}.${outputField[2]}.json}}`
	}
	const item = value.match(/^\{\{\s*((?:outer\.)*item(?:\.[\w-]+)?)\s*\}\}$/)
	if (item) return `{{${item[1]}.json}}`
	return null
}

function applyInputs(template: string, inputs?: Record<string, string>): string {
	let result = template
	for (const [key, value] of Object.entries(inputs ?? {})) {
		const escaped = escapeRegExp(key)
		result = result.replace(new RegExp(`\\{\\{\\s*${escaped}\\.output\\s*\\}\\}`, "g"), value)
		result = result.replace(new RegExp(`\\{\\{\\s*${escaped}\\.json\\s*\\}\\}`, "g"), jsonReferenceForInput(value) ?? JSON.stringify(value))
	}
	return result
}

function executionStepBase(
	step: PipelineStep,
	fallbackLabel: string,
	fallbackTimeout = 0,
): Pick<ExecutionStep, "id" | "label" | "timeout"> {
	const timeout = step.timeout ?? fallbackTimeout
	return {
		id: step.id,
		label: step.label ?? fallbackLabel,
		...(timeout > 0 ? { timeout } : {}),
	}
}

function taskStepToExecutionStep(step: PipelineTaskStep, task: TaskDefinition): ExecutionStep {
	if (step.forEach) {
		const itemStep: PipelineTaskStep = {
			...step,
			id: `${step.id}-item`,
			label: step.label ? `${step.label} Item` : task.name,
			forEach: undefined,
			dependsOn: undefined,
			timeout: undefined,
		}
		return {
			type: "loop",
			...executionStepBase(step, step.label ?? task.name, step.timeout ?? task.timeout),
			config: {
				stepId: step.forEach,
				parseAs: "json-array",
				concurrency: 1,
			},
			body: [taskStepToExecutionStep(itemStep, task)],
		}
	}

	const base = executionStepBase(step, task.name, task.timeout)
	if (task.type === "prompt" || task.type === "magi") {
		if (!("prompt" in task.config)) throw new Error(`Task "${task.id}" has invalid prompt config`)
		const config: Extract<ExecutionStep, { type: "prompt" | "magi" }>["config"] = {
			prompt: applyInputs(task.config.prompt, step.inputs),
		}
		if (task.config.outputType) config.outputType = task.config.outputType
		return { type: task.type, ...base, config } as ExecutionStep
	}

	if (!("command" in task.config)) throw new Error(`Task "${task.id}" has invalid shell config`)
	const config: Extract<ExecutionStep, { type: "shell" }>["config"] = {
		command: applyInputs(task.config.command, step.inputs),
	}
	if (task.config.cwd) config.cwd = applyInputs(task.config.cwd, step.inputs)
	if ((base.timeout ?? 0) > 0) config.timeout = base.timeout
	return { type: "shell", ...base, config }
}

function pipelineStepToExecutionStep(step: PipelineStep, tasks: Map<string, TaskDefinition>): ExecutionStep {
	if (isTaskStep(step)) {
		const task = tasks.get(step.task)
		if (!task) throw new Error(`Pipeline step "${step.id}" references missing task "${step.task}"`)
		return taskStepToExecutionStep(step, task)
	}

	if (step.type === "prompt" || step.type === "magi") {
		if (!("prompt" in step.config)) throw new Error(`Pipeline step "${step.id}" has invalid prompt config`)
		const config: Extract<ExecutionStep, { type: "prompt" | "magi" }>["config"] = {
			prompt: step.config.prompt,
		}
		if (step.config.outputType) config.outputType = step.config.outputType
		return { type: step.type, ...executionStepBase(step, step.label ?? step.id), config } as ExecutionStep
	}

	if (step.type === "shell") {
		if (!("command" in step.config)) throw new Error(`Pipeline step "${step.id}" has invalid shell config`)
		const config: Extract<ExecutionStep, { type: "shell" }>["config"] = {
			command: step.config.command,
		}
		if (step.config.cwd) config.cwd = step.config.cwd
		if ((step.timeout ?? 0) > 0) config.timeout = step.timeout
		return { type: "shell", ...executionStepBase(step, step.label ?? step.id), config }
	}

	if (step.type === "condition") {
		return {
			type: "condition",
			...executionStepBase(step, step.label ?? step.id),
			config: { question: step.question },
			yes: pipelineStepsToExecutionSteps(step.yes, tasks),
			no: pipelineStepsToExecutionSteps(step.no, tasks),
		}
	}

	if (step.type === "loop") {
		return {
			type: "loop",
			...executionStepBase(step, step.label ?? step.id),
			config: {
				stepId: step.stepId,
				parseAs: step.parseAs,
				...(step.concurrency ? { concurrency: step.concurrency } : {}),
			},
			body: pipelineStepsToExecutionSteps(step.body, tasks),
		}
	}

	if (step.type === "until") {
		return {
			type: "until",
			...executionStepBase(step, step.label ?? step.id),
			config: {
				condition: step.condition,
				maxIterations: step.maxIterations,
			},
			body: pipelineStepsToExecutionSteps(step.body, tasks),
		}
	}

	throw new Error(`Unsupported pipeline step type: ${step.type}`)
}

function pipelineStepsToExecutionSteps(steps: PipelineStep[], tasks: Map<string, TaskDefinition>): ExecutionStep[] {
	return orderedSteps(steps).map((step) => pipelineStepToExecutionStep(step, tasks))
}

export function pipelineToExecutionTarget(pipeline: PipelineDefinition, tasks: TaskDefinition[]): ExecutionTarget {
	return {
		id: pipeline.id,
		name: pipeline.name,
		steps: pipelineStepsToExecutionSteps(pipeline.steps, new Map(tasks.map((task) => [task.id, task]))),
	}
}

function createPipelineResolver(tasks: TaskDefinition[], options: DefinitionStoreOptions = {}): PipelineExecutionResolver {
	return {
		async resolvePipeline(nameOrSlug: string) {
			const pipeline = getPipelineByName(nameOrSlug, options)
			return pipeline ? pipelineToExecutionTarget(pipeline, tasks) : null
		},
		async enqueuePipeline(nameOrSlug, opts) {
			const item = await enqueuePipelineRun({
				pipeline: nameOrSlug,
				inputs: opts?.inputs,
				title: opts?.title,
				dedupeKey: opts?.dedupeKey,
				priority: opts?.priority,
			})
			return {
				id: item.id,
				status: item.status,
				pipelineId: item.pipelineId,
				taskId: item.taskId,
				title: item.title,
				dedupeKey: item.dedupeKey,
			}
		},
	}
}

export async function* executePipeline(
	pipeline: PipelineDefinition,
	tasks: TaskDefinition[],
	settings: Settings,
	signal?: AbortSignal,
	logger?: RunLogger,
	initialOutputs?: Record<string, string>,
	runMode: RunMode = "balanced",
): AsyncGenerator<ExecutionEvent> {
	const resolver = createPipelineResolver(tasks)
	yield* executeExecutionTarget(
		pipelineToExecutionTarget(pipeline, tasks),
		settings,
		signal,
		logger,
		initialOutputs,
		runMode,
		resolver,
	)
}
