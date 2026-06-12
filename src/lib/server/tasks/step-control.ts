/** Sanity ceiling on a step's timeout — well beyond any real task, bounds absurd values. */
const MAX_STEP_TIMEOUT_SECONDS = 24 * 60 * 60

export class StepTimeoutError extends Error {
	constructor(readonly seconds: number) {
		super(`Step timed out after ${seconds}s`)
		this.name = "StepTimeoutError"
	}
}

export interface StepControl {
	signal?: AbortSignal
	wait<T>(promise: Promise<T>): Promise<T>
	suspend<T>(promise: Promise<T>): Promise<T>
	clear(): void
}

export function createStepControl(step: { timeout?: number }, parentSignal?: AbortSignal): StepControl {
	// A configured timeout is honored as-is (0/undefined = no timeout), clamped only by
	// a 24h sanity ceiling so a typo can't pin a step open for a month.
	const seconds = Math.max(0, Math.min(MAX_STEP_TIMEOUT_SECONDS, Math.floor(step.timeout ?? 0)))
	if (seconds <= 0) {
		return {
			signal: parentSignal,
			wait: (promise) => promise,
			suspend: (promise) => promise,
			clear: () => {
				/* no timeout configured, so there is nothing to clear */
			},
		}
	}

	const controller = new AbortController()
	const abortFromParent = () => controller.abort(parentSignal?.reason)
	if (parentSignal?.aborted) abortFromParent()
	else parentSignal?.addEventListener("abort", abortFromParent, { once: true })

	let timeout: ReturnType<typeof setTimeout> | undefined
	let timeoutStartedAt: number | null = null
	let remainingMs = seconds * 1000
	let timedOut = false
	let rejectTimeout: ((err: Error) => void) | null = null
	const timeoutPromise = new Promise<never>((_, reject) => {
		rejectTimeout = reject
	})
	timeoutPromise.catch(() => {
		/* swallow: the rejection is delivered to whoever awaits it via wait()/suspend() */
	})

	const pauseTimeout = () => {
		if (!timeout) return
		clearTimeout(timeout)
		timeout = undefined
		if (timeoutStartedAt !== null) {
			remainingMs -= Date.now() - timeoutStartedAt
			timeoutStartedAt = null
		}
	}

	const triggerTimeout = () => {
		if (timedOut) return
		timedOut = true
		const err = new StepTimeoutError(seconds)
		controller.abort(err)
		rejectTimeout?.(err)
	}

	const startTimeout = () => {
		if (timeout || timedOut || controller.signal.aborted) return
		if (remainingMs <= 0) {
			triggerTimeout()
			return
		}
		timeoutStartedAt = Date.now()
		timeout = setTimeout(triggerTimeout, remainingMs)
	}

	return {
		signal: controller.signal,
		wait: (promise) => {
			startTimeout()
			return Promise.race([promise, timeoutPromise])
		},
		suspend: (promise) => {
			pauseTimeout()
			return promise
		},
		clear: () => {
			pauseTimeout()
			parentSignal?.removeEventListener("abort", abortFromParent)
		},
	}
}
