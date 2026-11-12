/** Browser fixtures run the same native HTTP/socket owners as production. */
import { createServer, type Server } from "node:http"
import { CLARA_DIR } from "$lib/server/core/paths"
import { registerExecutionHost } from "$lib/server/core/domain-client"
import runtime from "$lib/server/core/runtime-config"
import { startTestGoHost } from "./test-go-host"
const fronts = new WeakMap<Server, Awaited<ReturnType<typeof startTestGoHost>>>()
export async function closeTestSockets(server: Server) {
	await fronts.get(server)?.sockets(false)
}
export async function openTestSockets(server: Server) {
	await fronts.get(server)?.sockets(true)
}

export function serve(
	options: { port?: number; hostname?: string; wrapperFileFixture?: string },
	listener?: (info: { address: string; family: string; port: number }) => void,
	controlledClock = false,
): Server {
	// The handle supplies familiar fixture cleanup/events; it opens no Node listener.
	const server = createServer()
	let front: Awaited<ReturnType<typeof startTestGoHost>> | undefined
	const ready = (async () => {
		front = await startTestGoHost(CLARA_DIR, {
			controlledClock,
			controlledSockets: true,
			port: options.port,
			defaultUserId: runtime.server.defaultUserId,
			wrapperFileFixture: options.wrapperFileFixture,
		})
		registerExecutionHost()
		fronts.set(server, front)
		listener?.({ address: "127.0.0.1", family: "IPv4", port: Number(new URL(front.url).port) })
	})()
	server.close = (callback) => {
		void ready.then(
			async () => {
				try {
					await front?.close()
					callback?.()
				} catch (error) {
					callback?.(error as Error)
				}
			},
			(error: Error) => callback?.(error),
		)
		return server
	}
	void ready.catch((error: unknown) => server.emit("error", error))
	return server
}

export async function advanceTestClock(server: Server, milliseconds: number): Promise<number> {
	const front = fronts.get(server)
	if (!front) throw new Error("Start the controlled fixture before advancing its clock")
	const response = await fetch(front.url + "/_test/clock/advance", {
		method: "POST",
		body: JSON.stringify({ milliseconds }),
	})
	if (!response.ok) throw new Error("Controlled clock host unavailable")
	const value = (await response.json()) as { now: number }
	return value.now
}
