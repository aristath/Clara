import { interpretationCall } from "./interpretation-engine.ts"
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
	if (!durableState) return 0
	return interpretationCall("loop-start", [loopStep.id, items, durableState.get(loopKey)])
}

function loopBodyForItem(
	loopStep: LoopStep,
	item: string,
	iterPath: string,
	durableState: DurableRunState | undefined,
): ExecutionStep[] {
	if (!durableState) return loopStep.body
	const states = Object.fromEntries(
		loopStep.body.map((step) => {
			const key = durableStateKey(step.id, iterPath)
			return [key, durableState.get(key)]
		}),
	)
	const start = interpretationCall<number>("loop-body", [loopStep.body, item, iterPath, states])
	return loopStep.body.slice(start)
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
