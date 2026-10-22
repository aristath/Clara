/** One subconscious model inference at a time. Foreground compaction wins at request boundaries. */
let occupied = false
interface Waiter {
	background: boolean
	resolve: (release: () => void) => void
	signal?: AbortSignal
	abort: () => void
}
const waiting: Waiter[] = []
/** Aggregate inference activity only; no private session or thought content. */
export function subconciousActive(): boolean {
	return occupied
}
function pump() {
	if (occupied || !waiting.length) return
	const index = waiting.findIndex((w) => !w.background)
	const next = waiting.splice(index < 0 ? 0 : index, 1)[0]
	next.signal?.removeEventListener("abort", next.abort)
	occupied = true
	let released = false
	next.resolve(() => {
		if (!released) {
			released = true
			occupied = false
			pump()
		}
	})
}
export function acquireSubconcious(background: boolean, signal?: AbortSignal): Promise<() => void> {
	signal?.throwIfAborted()
	return new Promise((resolve, reject) => {
		const waiter: Waiter = {
			background,
			resolve,
			signal,
			abort: () => {
				const index = waiting.indexOf(waiter)
				if (index >= 0) waiting.splice(index, 1)
				const reason: unknown = signal?.reason
				reject(reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"))
			},
		}
		waiting.push(waiter)
		signal?.addEventListener("abort", waiter.abort, { once: true })
		pump()
	})
}
