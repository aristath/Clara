/** Browser fixtures use the same authenticated socket routes as production. */
import { serve as serveHttp, type ServerType } from "@hono/node-server"
import { attachAppWebSockets } from "./app-websockets"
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
export const serve: typeof serveHttp = (options, listener) => {
	const server = serveHttp(options, listener)
	openTestSockets(server)
	server.once("close", () => closeTestSockets(server))
	return server
}
