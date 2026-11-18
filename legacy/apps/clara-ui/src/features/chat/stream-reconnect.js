import { isAbortError } from "../../browser/index.js"
export async function reconnectChatStream(client, sessionId, runId, afterEventIndex, signal, allowRecent = false) {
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
export function waitForChatReconnect(delayMs, signal) {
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
