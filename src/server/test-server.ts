/** Browser fixtures use the same authenticated socket routes as production. */
import { createAdaptorServer, serve as serveHttp, type ServerType } from "@hono/node-server"
import { attachAppWebSockets } from "./app-websockets"
import { join } from "node:path"
import { CLARA_DIR } from "$lib/server/core/paths"
import { registerExecutionHost } from "$lib/server/core/domain-client"
import runtime from "$lib/server/core/runtime-config"
import { listenPrivate } from "./private-listener"
import { isPrivateServer } from "./local-service-request"
import { privateApplicationRequest } from "./runtime"
import { startTestGoHost } from "./test-go-host"
const fronts = new WeakMap<ServerType, Awaited<ReturnType<typeof startTestGoHost>>>()
const sockets = new WeakMap<ServerType, () => void>()
export function closeTestSockets(server: ServerType) {
	const close = sockets.get(server)
	sockets.delete(server)
	close?.()
}
export function openTestSockets(server: ServerType) {
	closeTestSockets(server)
	sockets.set(server, attachAppWebSockets(server))
}
export function serve(
	options: NonNullable<Parameters<typeof serveHttp>[0]>,
	listener?: Parameters<typeof serveHttp>[1],
	controlledClock = false,
): ServerType {
	if (!options?.fetch) throw new Error("Browser fixture requires its application fetch handler")
	const application = options.fetch
	const server = createAdaptorServer({
		...options,
		fetch: (request, env) => privateApplicationRequest(request, env, isPrivateServer(server), application),
	})
	openTestSockets(server)
	let front: Awaited<ReturnType<typeof startTestGoHost>> | undefined
	const ready = (async () => {
		await listenPrivate(server, join(CLARA_DIR, "legacy-core.sock"))
		front = await startTestGoHost(CLARA_DIR, {
			controlledClock,
			port: options.port,
			defaultUserId: runtime.server.defaultUserId,
		})
		registerExecutionHost()
		fronts.set(server, front)
		listener?.({ address: "127.0.0.1", family: "IPv4", port: Number(new URL(front.url).port) })
	})()
	const close = server.close.bind(server)
	server.close = ((callback) => {
		closeTestSockets(server)
		void ready.then(
			async () => {
				await front?.close()
				close(callback)
			},
			(error: Error) => {
				close(() => callback?.(error))
			},
		)
		return server
	}) as typeof server.close
	void ready.catch((error: unknown) => server.emit("error", error))
	server.once("close", () => closeTestSockets(server))
	return server
}

export async function advanceTestClock(server: ServerType, milliseconds: number): Promise<number> {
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
