import { errorMessage } from "@clara/shared"
import type { ClaraServerHandle } from "./runtime"

interface ShutdownProcess {
	on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown
	exit(code: number): void
}

/** The standalone server owns shutdown independently of any client or terminal. */
export function installServerShutdownHandlers(
	server: Pick<ClaraServerHandle, "close" | "playbooksDrained">,
	host: ShutdownProcess = process,
	timeoutMs = 25_000,
): void {
	let closing = false
	const stop = async () => {
		if (closing) return
		closing = true
		let deadline: ReturnType<typeof setTimeout> | undefined
		try {
			const closing = server.close()
			// Attach immediately while useful playbook work is still settling.
			void closing.catch(() => undefined)
			await server.playbooksDrained
			deadline = setTimeout(() => host.exit(1), timeoutMs)
			deadline.unref()
			await closing
			clearTimeout(deadline)
			host.exit(0)
		} catch (error) {
			clearTimeout(deadline)
			console.error("Clara shutdown failed:", errorMessage(error))
			host.exit(1)
		}
	}
	host.on("SIGINT", () => {
		void stop()
	})
	host.on("SIGTERM", () => {
		void stop()
	})
}
