import type { ServerType } from "@hono/node-server"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { WebSocketServer, type WebSocket } from "ws"
import { authenticatedUserIdFromCookies } from "$lib/server/core/auth"
import { createRequestCookies } from "./cookies"
import { LOCAL_SERVICE_REQUEST_HEADER, PROXY_LOCAL_HEADER, PROXY_TOKEN_HEADER } from "./local-service-request"

type Route = (socket: WebSocket, userId: string, url: URL) => void | Promise<void>

/** One upgrade router avoids competing listeners rejecting each other's routes. */
export function attachAuthenticatedWebSockets(server: ServerType, routes: Record<string, Route>): () => void {
	const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
	let closing = false
	const reject = (socket: Duplex, status: number) =>
		socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
	const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		delete request.headers[PROXY_TOKEN_HEADER]
		delete request.headers[PROXY_LOCAL_HEADER]
		delete request.headers[LOCAL_SERVICE_REQUEST_HEADER]
		socket.on("error", () => socket.destroy())
		void (async () => {
			const url = new URL(request.url ?? "/", "http://localhost")
			const route = routes[url.pathname]
			if (!route) return reject(socket, 404)
			if (closing) return reject(socket, 503)
			const origin = request.headers.origin ? new URL(request.headers.origin) : null
			if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.host !== request.headers.host)
				return reject(socket, 403)
			const userId = await authenticatedUserIdFromCookies(createRequestCookies(request.headers.cookie ?? null))
			if (!userId) return reject(socket, 401)
			const expectedUser = url.searchParams.get("expectedUser")
			if (expectedUser && expectedUser !== userId) return reject(socket, 409)
			if (closing || socket.destroyed) return reject(socket, 503)
			wss.handleUpgrade(request, socket, head, (ws) => {
				Promise.resolve()
					.then(() => route(ws, userId, url))
					.catch(() => ws.close(1011, "Unable to open subscription"))
			})
		})().catch(() => reject(socket, 400))
	}
	server.on("upgrade", upgrade)
	return () => {
		closing = true
		server.off("upgrade", upgrade)
		for (const socket of wss.clients) socket.terminate()
		wss.close()
	}
}
