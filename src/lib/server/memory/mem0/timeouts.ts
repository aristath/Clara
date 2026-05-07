export const DEFAULT_MEM0_OPERATION_TIMEOUT_MS = 30_000

function normalizeTimeoutMs(timeoutMs: number | undefined): number {
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) return DEFAULT_MEM0_OPERATION_TIMEOUT_MS
	return Math.max(1, Math.floor(timeoutMs))
}

export async function withTimeout<T>(
	label: string,
	timeoutMs: number | undefined,
	operation: () => Promise<T>,
): Promise<T> {
	const ms = normalizeTimeoutMs(timeoutMs)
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
	operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const ms = normalizeTimeoutMs(timeoutMs)
	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(), ms)
	try {
		return await operation(controller.signal)
	} catch (error) {
		if (controller.signal.aborted) throw new Error(`${label} timed out after ${ms}ms`)
		throw error
	} finally {
		clearTimeout(timeout)
	}
}
