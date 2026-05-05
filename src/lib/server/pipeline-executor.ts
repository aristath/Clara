import { executeWorkflow, type ExecutionEvent } from "./executor"
import type { Settings } from "./settings"
import type { RunLogger } from "./run-log"
import type { Workflow, FlowStep } from "$lib/types/workflow"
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

function applyInputs(template: string, inputs?: Record<string, string>): string {
	let result = template
	for (const [key, value] of Object.entries(inputs ?? {})) {
		const escaped = escapeRegExp(key)
		result = result.replace(new RegExp(`\\{\\{\\s*${escaped}\\.output\\s*\\}\\}`, "g"), value)
		result = result.replace(new RegExp(`\\{\\{\\s*${escaped}\\.json\\s*\\}\\}`, "g"), JSON.stringify(value))
	}
	return result
}

function flowStepBase(step: PipelineStep, fallbackLabel: string, fallbackTimeout = 0): Pick<FlowStep, "id" | "label" | "timeout"> {
	const timeout = step.timeout ?? fallbackTimeout
	return {
		id: step.id,
		label: step.label ?? fallbackLabel,
		...(timeout > 0 ? { timeout } : {}),
	}
}

function taskStepToFlowStep(step: PipelineTaskStep, task: TaskDefinition): FlowStep {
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
			...flowStepBase(step, step.label ?? task.name, step.timeout ?? task.timeout),
			config: {
				stepId: step.forEach,
				parseAs: "json-array",
				concurrency: 1,
			},
			body: [taskStepToFlowStep(itemStep, task)],
		}
	}

	const base = flowStepBase(step, task.name, task.timeout)
	if (task.type === "prompt" || task.type === "magi") {
		if (!("prompt" in task.config)) throw new Error(`Task "${task.id}" has invalid prompt config`)
		const config: Extract<FlowStep, { type: "prompt" | "magi" }>["config"] = {
			prompt: applyInputs(task.config.prompt, step.inputs),
		}
		if (task.config.outputType) config.outputType = task.config.outputType
		return { type: task.type, ...base, config } as FlowStep
	}

	if (!("command" in task.config)) throw new Error(`Task "${task.id}" has invalid shell config`)
	const config: Extract<FlowStep, { type: "shell" }>["config"] = {
		command: applyInputs(task.config.command, step.inputs),
	}
	if (task.config.cwd) config.cwd = applyInputs(task.config.cwd, step.inputs)
	if ((base.timeout ?? 0) > 0) config.timeout = base.timeout
	return { type: "shell", ...base, config }
}

function pipelineStepToFlowStep(step: PipelineStep, tasks: Map<string, TaskDefinition>): FlowStep {
	if (isTaskStep(step)) {
		const task = tasks.get(step.task)
		if (!task) throw new Error(`Pipeline step "${step.id}" references missing task "${step.task}"`)
		return taskStepToFlowStep(step, task)
	}

	if (step.type === "condition") {
		return {
			type: "condition",
			...flowStepBase(step, step.label ?? step.id),
			config: { question: step.question },
			yes: pipelineStepsToFlowSteps(step.yes, tasks),
			no: pipelineStepsToFlowSteps(step.no, tasks),
		}
	}

	if (step.type === "loop") {
		return {
			type: "loop",
			...flowStepBase(step, step.label ?? step.id),
			config: {
				stepId: step.stepId,
				parseAs: step.parseAs,
				...(step.concurrency ? { concurrency: step.concurrency } : {}),
			},
			body: pipelineStepsToFlowSteps(step.body, tasks),
		}
	}

	return {
		type: "until",
		...flowStepBase(step, step.label ?? step.id),
		config: {
			condition: step.condition,
			maxIterations: step.maxIterations,
		},
		body: pipelineStepsToFlowSteps(step.body, tasks),
	}
}

function pipelineStepsToFlowSteps(steps: PipelineStep[], tasks: Map<string, TaskDefinition>): FlowStep[] {
	return orderedSteps(steps).map((step) => pipelineStepToFlowStep(step, tasks))
}

export function pipelineToWorkflow(pipeline: PipelineDefinition, tasks: TaskDefinition[]): Workflow {
	return {
		id: pipeline.id,
		name: pipeline.name,
		schedule: pipeline.schedule,
		...(pipeline.schedulePolicy ? { schedulePolicy: pipeline.schedulePolicy } : {}),
		enabled: pipeline.enabled,
		steps: pipelineStepsToFlowSteps(pipeline.steps, new Map(tasks.map((task) => [task.id, task]))),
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
	yield* executeWorkflow(pipelineToWorkflow(pipeline, tasks), settings, signal, logger, initialOutputs, runMode)
}
