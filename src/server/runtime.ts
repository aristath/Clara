import runtime from "../lib/server/core/runtime-config.ts"
import { serve, type ServerType } from "@hono/node-server"
import { app } from "./app"
import {
	DEFAULT_BODY_SIZE_LIMIT_BYTES,
	enforceRequestBodyLimit,
	payloadTooLargeResponse,
	PayloadTooLargeError,
} from "./body-limit"
import { withLocalServiceRequestMarker } from "./local-service-request"
import { startBackgroundServices, stopBackgroundServices } from "./startup"
import { attachAppWebSockets } from "./app-websockets"

export interface ClaraServerHandle {
	server: ServerType
	port: number
	hostname: string
	close: () => Promise<void>
}

export interface StartClaraServerOptions {
	port?: number
	hostname?: string
	log?: boolean
	legacyProxyMode?: boolean
	backgroundServices?: boolean
}

export function startClaraServer(options: StartClaraServerOptions = {}): ClaraServerHandle {
	const port = options.port ?? (options.legacyProxyMode ? runtime.server.legacyPort : runtime.server.port)
	const hostname = options.hostname ?? (options.legacyProxyMode ? "127.0.0.1" : runtime.server.hostname)
	let shuttingDown = false

	const server = serve(
		{
			fetch: async (request, env) => {
				if (shuttingDown) return new Response("Clara is shutting down", { status: 503 })
				const appRequest = withLocalServiceRequestMarker(request, env, options.legacyProxyMode)
				try {
					await enforceRequestBodyLimit(appRequest, env, requestBodySizeLimit(appRequest))
				} catch (err) {
					if (err instanceof PayloadTooLargeError) return payloadTooLargeResponse()
					throw err
				}
				if (shuttingDown) return new Response("Clara is shutting down", { status: 503 })
				return app.fetch(appRequest)
			},
			port,
			hostname,
			autoCleanupIncoming: true,
		},
		(info) => {
			if (options.log !== false) console.log(`Clara listening on http://${info.address}:${info.port}`)
		},
	)
	const closeSockets = attachAppWebSockets(server)
	const background = options.backgroundServices !== false
	if (background) startBackgroundServices(options.legacyProxyMode ? runtime.server.port : port)
	let closing: Promise<void> | null = null
	const closeHttpServer = () =>
		new Promise<void>((resolve, reject) => {
			server.close((err?: Error) => {
				if (err) reject(err)
				else resolve()
			})
		})

	return {
		server,
		port,
		hostname,
		close: () => {
			closing ??= (async () => {
				shuttingDown = true
				closeSockets()
				const httpClosed = closeHttpServer()
				// Close persistent SSE/stream connections as well as idle keep-alives.
				if ("closeAllConnections" in server) server.closeAllConnections()
				const results = await Promise.allSettled([
					background ? stopBackgroundServices() : Promise.resolve(),
					httpClosed,
				])
				const errors = results.filter((result) => result.status === "rejected")
				if (errors.length)
					throw new AggregateError(
						errors.map((result): unknown => result.reason),
						"Server shutdown failed",
					)
			})()
			return closing
		},
	}
}

export function requestBodySizeLimit(request: Request): number {
	if (new URL(request.url).pathname.startsWith("/api/mobile/")) return 4096
	return new URL(request.url).pathname === "/api/chat/attachments"
		? Number.POSITIVE_INFINITY
		: DEFAULT_BODY_SIZE_LIMIT_BYTES
}
