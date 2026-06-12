export function normalizeTimeoutMs(timeoutMs: number | undefined, fallbackMs: number): number {
	const fallback = Math.max(1, Math.floor(fallbackMs))
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) return fallback
	return Math.max(1, Math.floor(timeoutMs))
}

export async function withTimeout<T>(
	label: string,
	timeoutMs: number | undefined,
	fallbackMs: number,
	operation: () => Promise<T>,
): Promise<T> {
	const ms = normalizeTimeoutMs(timeoutMs, fallbackMs)
	let timeout: ReturnType<typeof setTimeout> | null = null
	try {
		return await Promise.race([
			operation(),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
			}),
		])
	} finally {
		if (timeout) clearTimeout(timeout)
	}
}

export async function withAbortTimeout<T>(
	label: string,
	timeoutMs: number | undefined,
	fallbackMs: number,
	operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const ms = normalizeTimeoutMs(timeoutMs, fallbackMs)
	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(), ms)
	try {
		return await operation(controller.signal)
	} catch (error) {
		if (controller.signal.aborted) throw new Error(`${label} timed out after ${ms}ms`, { cause: error })
		throw error
	} finally {
		clearTimeout(timeout)
	}
}
