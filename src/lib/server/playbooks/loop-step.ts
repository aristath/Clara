import { readFile } from "node:fs/promises"
import { runParallelLoop } from "./loop-runner"
import { formatLoopSummary, parseItems } from "./step-output"
import { expandPath } from "../core/workspace"
import type { StepControl } from "./step-control"
import type { ExecutionEvent, ExecutionStep } from "./execution-types"
import { durableStateKey, type DurableRunState } from "./durable-run-state"

type LoopStep = Extract<ExecutionStep, { type: "loop" }>

export interface LoopStepResult {
	summary: string
	childErrored: boolean
}

export type LoopBodyRunner = (
	body: ExecutionStep[],
	outputs: Map<string, string>,
	itemStack: string[],
	loopPath: string,
) => AsyncGenerator<ExecutionEvent, string>

export async function* runLoopStep(
	loopStep: LoopStep,
	outputs: Map<string, string>,
	itemStack: string[],
	loopPath: string,
	workspace: string,
	playbookId: string,
	playbookCwd: string,
	playbookCwdResolver: (playbookId: string) => string,
	durableState: DurableRunState | undefined,
	stepSignal: AbortSignal | undefined,
	stepControl: StepControl,
	runBody: LoopBodyRunner,
): AsyncGenerator<ExecutionEvent, LoopStepResult> {
	const sourceOutput = await readLoopSource(
		loopStep,
		outputs,
		workspace,
		playbookId,
		playbookCwd,
		playbookCwdResolver,
	)
	const parsedItems = parseItems(sourceOutput, loopStep.config.parseAs)
	const items = parsedItems.items
	const concurrency = Math.max(1, loopStep.config.concurrency ?? 1)
	const loopKey = durableStateKey(loopStep.id, loopPath)
	const startIndex = loopStartIndex(loopStep, loopKey, items, durableState)
	let iterationOutputs: string[]
	let childErrored = false

	if (concurrency === 1) {
		iterationOutputs = []
		for (let idx = startIndex; idx < items.length; idx++) {
			if (stepSignal?.aborted) break
			await durableState?.set(loopKey, items[idx])
			const iterPath = loopPath ? `${loopPath}/${loopStep.id}[${idx}]` : `${loopStep.id}[${idx}]`
			const iterOutputs = new Map(outputs)
			const innerStack = [items[idx], ...itemStack]
			const gen = runBody(
				loopBodyForItem(loopStep, items[idx], iterPath, durableState),
				iterOutputs,
				innerStack,
				iterPath,
			)
			let r = await stepControl.wait(gen.next())
			while (!r.done) {
				if (isStepError(r.value)) childErrored = true
				yield r.value
				r = await stepControl.wait(gen.next())
			}
			iterationOutputs.push(r.value)
			if (childErrored) break
			await durableState?.set(loopKey, items[idx + 1] ?? "done")
		}
	} else {
		if (durableState) throw new Error(`Loop "${loopStep.id}" cannot use concurrency with durable state`)
		const snapshotOutputs = new Map(outputs)
		const parallelGen = runParallelLoop(
			items,
			concurrency,
			(loopItem, idx) => {
				const iterPath = loopPath ? `${loopPath}/${loopStep.id}[${idx}]` : `${loopStep.id}[${idx}]`
				const innerStack = [loopItem, ...itemStack]
				return runBody(loopStep.body, new Map(snapshotOutputs), innerStack, iterPath)
			},
			stepSignal,
			(idx) => {
				const iterPath = loopPath ? `${loopPath}/${loopStep.id}[${idx}]` : `${loopStep.id}[${idx}]`
				return { id: loopStep.id, label: `${loopStep.label} [${idx}]`, loopPath: iterPath }
			},
		)
		let r = await stepControl.wait(parallelGen.next())
		while (!r.done) {
			if (isStepError(r.value)) childErrored = true
			yield r.value
			r = await stepControl.wait(parallelGen.next())
		}
		iterationOutputs = r.value
	}

	return {
		summary: formatLoopSummary(items.length, iterationOutputs),
		childErrored,
	}
}

function loopStartIndex(
	loopStep: LoopStep,
	loopKey: string,
	items: string[],
	durableState: DurableRunState | undefined,
): number {
	const current = durableState?.get(loopKey)
	if (!current || current === "running") return 0
	if (current === "done") return items.length
	const index = items.indexOf(current)
	if (index < 0) {
		throw new Error(`Loop "${loopStep.id}" state points to an item that is not in the current item list`)
	}
	return index
}

function loopBodyForItem(
	loopStep: LoopStep,
	item: string,
	iterPath: string,
	durableState: DurableRunState | undefined,
): ExecutionStep[] {
	const activeChildIndex = loopStep.body.findIndex((step) => {
		const value = durableState?.get(durableStateKey(step.id, iterPath))
		return value === item || (step.type === "loop" && Boolean(value) && value !== "done")
	})
	if (activeChildIndex < 0) return loopStep.body
	// Recreate transient outputs required by the active child without replaying
	// unrelated file-backed setup steps for the current loop item.
	return loopStep.body.slice(resumeStartIndex(loopStep.body, activeChildIndex))
}

function resumeStartIndex(steps: ExecutionStep[], activeIndex: number): number {
	const localIndex = new Map(steps.map((step, index) => [step.id, index]))
	const visited = new Set<string>()
	let startIndex = activeIndex

	function visit(step: ExecutionStep): void {
		for (const ref of requiredOutputRefs(step)) {
			if (visited.has(ref)) continue
			visited.add(ref)
			const index = localIndex.get(ref)
			if (index === undefined || index >= activeIndex) continue
			startIndex = Math.min(startIndex, index)
			visit(steps[index])
		}
	}

	visit(steps[activeIndex])
	return startIndex
}

function requiredOutputRefs(step: ExecutionStep): Set<string> {
	const refs = new Set<string>()
	if (step.type === "loop" && step.config.stepId) refs.add(step.config.stepId)
	for (const template of stepTemplates(step)) {
		for (const match of template.matchAll(/\{\{([^}]+)\}\}/g)) {
			const expression = match[1].trim()
			if (expression.endsWith("?")) continue
			const id = stepOutputRefId(expression)
			if (id) refs.add(id)
		}
	}
	return refs
}

function stepTemplates(step: ExecutionStep): string[] {
	if (step.type === "prompt" || step.type === "magi") return [step.config.prompt]
	if (step.type === "condition") return [step.config.question]
	if (step.type === "shell") return [step.config.command, step.config.cwd ?? ""]
	if (step.type === "loop") return []
	if (step.type === "until") return [step.config.condition ?? ""]
	return []
}

function stepOutputRefId(expression: string): string | undefined {
	if (
		expression === "item" ||
		expression.startsWith("item.") ||
		expression === "outer" ||
		expression.startsWith("outer.")
	) {
		return undefined
	}
	const match = /^([A-Za-z0-9_.-]+)\.(?:output|json|[\w-]+(?:\.json)?)$/.exec(expression)
	return match?.[1]
}

async function readLoopSource(
	loopStep: LoopStep,
	outputs: Map<string, string>,
	workspace: string,
	playbookId: string,
	playbookCwd: string,
	playbookCwdResolver: (playbookId: string) => string,
): Promise<string> {
	if (loopStep.config.itemsFrom) {
		return readFile(
			expandPath(loopStep.config.itemsFrom, { workspace, playbookId, playbookCwd, playbookCwdResolver }),
			"utf-8",
		)
	}
	if (loopStep.config.stepId) {
		return outputs.get(loopStep.config.stepId) ?? ""
	}
	throw new Error(`Loop "${loopStep.id}" must define stepId or itemsFrom`)
}

function isStepError(event: ExecutionEvent): boolean {
	return event.type === "node:error"
}
