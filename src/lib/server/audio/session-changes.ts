/** Host microphone selection must follow chat metadata and focus changes, without a phone sync layer. */
const listeners = new Set<() => void>()
let pending = false
export function publishSessionChange(): void {
	if (pending) return
	pending = true
	queueMicrotask(() => {
		pending = false
		for (const listener of listeners) listener()
	})
}
export function subscribeSessionChanges(listener: () => void): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}
