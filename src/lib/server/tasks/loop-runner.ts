import type { ExecutionEvent } from "./execution-types"

export async function* runParallelLoop(
	items: string[],
	concurrency: number,
	runItem: (item: string, index: number) => AsyncGenerator<ExecutionEvent, string>,
	signal?: AbortSignal,
	describeError?: (index: number) => { id: string; label: string; loopPath?: string },
): AsyncGenerator<ExecutionEvent, string[]> {
	const results: string[] = new Array(items.length).fill("")
	const pending: ExecutionEvent[] = []
	let notify: (() => void) | null = null
	let remaining = items.length
	let nextIdx = 0

	const wake = () => { notify?.(); notify = null }

	const worker = async () => {
		while (!signal?.aborted) {
			const idx = nextIdx++
			if (idx >= items.length) break
			try {
				const gen = runItem(items[idx], idx)
				let r = await gen.next()
				while (!r.done) { pending.push(r.value); wake(); r = await gen.next() }
				results[idx] = r.value
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err)
				console.error(`runParallelLoop: iteration ${idx} threw unexpectedly:`, err)
				const target = describeError?.(idx) ?? { id: `iteration-${idx}`, label: `Iteration ${idx + 1}` }
				pending.push({
					type: "node:error",
					id: target.id,
					label: target.label,
					error: message,
					...(target.loopPath ? { loopPath: target.loopPath } : {}),
				})
				results[idx] = `Error: ${message}`
			}
			remaining--
			wake()
			if (signal?.aborted) break
		}
	}

	const workerCount = Math.min(concurrency, items.length)
	const workerPromises = Array.from({ length: workerCount }, () => worker())

	while (remaining > 0 || pending.length > 0) {
		while (pending.length > 0) yield pending.shift()!
		if (remaining > 0) await new Promise<void>(res => { notify = res })
	}
	while (pending.length > 0) yield pending.shift()!

	await Promise.all(workerPromises)
	return results
}
