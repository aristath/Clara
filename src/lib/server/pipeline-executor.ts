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
} from "$lib/types/task-pipeline"
import type { RunMode } from "$lib/run-mode"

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

function executionStepBase(
	step: PipelineStep,
	fallbackLabel: string,
): Pick<ExecutionStep, "id" | "label" | "timeout"> {
	return {
		id: step.id,
		label: step.label ?? fallbackLabel,
		...((step.timeout ?? 0) > 0 ? { timeout: step.timeout } : {}),
	}
}

function pipelineStepToExecutionStep(step: PipelineStep): ExecutionStep {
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
			yes: pipelineStepsToExecutionSteps(step.yes),
			no: pipelineStepsToExecutionSteps(step.no),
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
			body: pipelineStepsToExecutionSteps(step.body),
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
			body: pipelineStepsToExecutionSteps(step.body),
		}
	}

	throw new Error(`Unsupported pipeline step type: ${step.type}`)
}

function pipelineStepsToExecutionSteps(steps: PipelineStep[]): ExecutionStep[] {
	return orderedSteps(steps).map((step) => pipelineStepToExecutionStep(step))
}

export function pipelineToExecutionTarget(pipeline: PipelineDefinition): ExecutionTarget {
	return {
		id: pipeline.id,
		name: pipeline.name,
		steps: pipelineStepsToExecutionSteps(pipeline.steps),
	}
}

function createPipelineResolver(options: DefinitionStoreOptions = {}): PipelineExecutionResolver {
	return {
		async resolvePipeline(nameOrSlug: string) {
			const pipeline = getPipelineByName(nameOrSlug, options)
			return pipeline ? pipelineToExecutionTarget(pipeline) : null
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
				scheduleId: item.scheduleId,
				title: item.title,
				dedupeKey: item.dedupeKey,
			}
		},
	}
}

export async function* executePipeline(
	pipeline: PipelineDefinition,
	settings: Settings,
	signal?: AbortSignal,
	logger?: RunLogger,
	initialOutputs?: Record<string, string>,
	runMode: RunMode = "balanced",
): AsyncGenerator<ExecutionEvent> {
	const resolver = createPipelineResolver()
	yield* executeExecutionTarget(
		pipelineToExecutionTarget(pipeline),
		settings,
		signal,
		logger,
		initialOutputs,
		runMode,
		resolver,
	)
}
