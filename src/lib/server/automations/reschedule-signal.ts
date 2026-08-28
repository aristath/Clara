type RescheduleListener = () => void

const listeners = new Set<RescheduleListener>()

/** Notify the scheduler after a rule or scheduled entity has committed. */
export function requestAutomationScheduleRefresh(): void {
	const requestedListeners = [...listeners]
	queueMicrotask(() => {
		for (const listener of requestedListeners) {
			if (listeners.has(listener)) listener()
		}
	})
}

export function subscribeAutomationScheduleRefresh(listener: RescheduleListener): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}
