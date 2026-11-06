import { createClaraClient, isAbortError, type ChatRunStream } from "@clara/shared"

export async function reconnectChatStream(
	client: ReturnType<typeof createClaraClient>,
	sessionId: string,
	runId: string | null,
	afterEventIndex: number,
	signal: AbortSignal,
	allowRecent = false,
): Promise<ChatRunStream | null> {
	for (;;) {
		if (signal.aborted) return null
		try {
			return await client.chat.reconnect(sessionId, signal, {
				runId,
				afterEventIndex: afterEventIndex >= 0 ? afterEventIndex : undefined,
				allowRecent,
			})
		} catch (error) {
			if (signal.aborted || isAbortError(error)) return null
			await waitForChatReconnect(1_000, signal)
		}
	}
}

export function waitForChatReconnect(delayMs: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve()
		const timer = window.setTimeout(done, delayMs)
		function done() {
			window.clearTimeout(timer)
			signal.removeEventListener("abort", done)
			resolve()
		}
		signal.addEventListener("abort", done, { once: true })
	})
}
