import type { ServerType } from "@hono/node-server"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { WebSocketServer, type WebSocket } from "ws"
import { isPrivateServer, trustedProxyIdentity } from "./local-service-request"

type Route = (socket: WebSocket, userId: string, url: URL) => void | Promise<void>

/** One upgrade router avoids competing listeners rejecting each other's routes. */
export function attachAuthenticatedWebSockets(server: ServerType, routes: Record<string, Route>): () => void {
	const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
	let closing = false
	const reject = (socket: Duplex, status: number) =>
		socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
	const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const headers = new Headers()
		for (const [name, value] of Object.entries(request.headers)) {
			if (typeof value === "string") headers.append(name, value)
			else if (Array.isArray(value)) for (const part of value) headers.append(name, part)
		}
		const identity = trustedProxyIdentity(headers, isPrivateServer(server))
		for (const name of Object.keys(request.headers))
			if (name === "x-clara-local-service-request" || name.startsWith("x-clara-proxy-"))
				delete request.headers[name]
		socket.on("error", () => socket.destroy())
		try {
			const url = new URL(request.url ?? "/", "http://localhost")
			const route = routes[url.pathname]
			if (!route) return reject(socket, 404)
			if (closing) return reject(socket, 503)
			const userId = identity?.authenticatedUserId
			if (!userId) return reject(socket, 401)
			const expectedUser = url.searchParams.get("expectedUser")
			if (expectedUser && expectedUser !== userId) return reject(socket, 409)
			if (closing || socket.destroyed) return reject(socket, 503)
			wss.handleUpgrade(request, socket, head, (ws) => {
				Promise.resolve()
					.then(() => route(ws, userId, url))
					.catch(() => ws.close(1011, "Unable to open subscription"))
			})
		} catch {
			reject(socket, 400)
		}
	}
	server.on("upgrade", upgrade)
	return () => {
		closing = true
		server.off("upgrade", upgrade)
		for (const socket of wss.clients) socket.terminate()
		wss.close()
	}
}
