import { readFile } from "node:fs/promises"
import { runParallelLoop } from "./loop-runner"
import { formatLoopSummary, parseItems } from "./step-output"
import { expandPath } from "../core/workspace"
import type { StepControl } from "./step-control"
import type { ExecutionEvent, ExecutionStep } from "./execution-types"
import type { DurableRunState } from "./durable-run-state"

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
	durableState: DurableRunState | undefined,
	stepSignal: AbortSignal | undefined,
	stepControl: StepControl,
	runBody: LoopBodyRunner,
): AsyncGenerator<ExecutionEvent, LoopStepResult> {
	const sourceOutput = await readLoopSource(loopStep, outputs, workspace)
	const parsedItems = parseItems(sourceOutput, loopStep.config.parseAs)
	const items = parsedItems.items
	const concurrency = Math.max(1, loopStep.config.concurrency ?? 1)
	const startIndex = loopStartIndex(loopStep, items, durableState)
	let iterationOutputs: string[]
	let childErrored = false

	if (concurrency === 1) {
		iterationOutputs = []
		for (let idx = startIndex; idx < items.length; idx++) {
			if (stepSignal?.aborted) break
			await durableState?.set(loopStep.id, items[idx])
			const iterPath = loopPath ? `${loopPath}/${loopStep.id}[${idx}]` : `${loopStep.id}[${idx}]`
			const iterOutputs = new Map(outputs)
			const innerStack = [items[idx], ...itemStack]
			const gen = runBody(loopBodyForItem(loopStep, items[idx], durableState), iterOutputs, innerStack, iterPath)
			let r = await stepControl.wait(gen.next())
			while (!r.done) {
				if (isStepError(r.value)) childErrored = true
				yield r.value
				r = await stepControl.wait(gen.next())
			}
			iterationOutputs.push(r.value)
			if (childErrored) break
			await durableState?.set(loopStep.id, items[idx + 1] ?? "done")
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

function loopBodyForItem(
	loopStep: LoopStep,
	item: string,
	durableState: DurableRunState | undefined,
): ExecutionStep[] {
	const activeChildIndex = loopStep.body.findIndex((step) => durableState?.get(step.id) === item)
	return activeChildIndex < 0 ? loopStep.body : loopStep.body.slice(activeChildIndex)
}

function loopStartIndex(
	loopStep: LoopStep,
	items: string[],
	durableState: DurableRunState | undefined,
): number {
	const current = durableState?.get(loopStep.id)
	if (!current || current === "running") return 0
	if (current === "done") return items.length
	const index = items.indexOf(current)
	if (index < 0) {
		throw new Error(`Loop "${loopStep.id}" state points to an item that is not in the current item list`)
	}
	return index
}

async function readLoopSource(
	loopStep: LoopStep,
	outputs: Map<string, string>,
	workspace: string,
): Promise<string> {
	if (loopStep.config.itemsFrom) {
		return readFile(expandPath(loopStep.config.itemsFrom, workspace), "utf-8")
	}
	if (loopStep.config.stepId) {
		return outputs.get(loopStep.config.stepId) ?? ""
	}
	throw new Error(`Loop "${loopStep.id}" must define stepId or itemsFrom`)
}

function isStepError(event: ExecutionEvent): boolean {
	return event.type === "node:error"
}
