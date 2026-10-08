import { serve, type ServerType } from "@hono/node-server"
import { firstNonEmpty } from "@clara/shared"
import { app } from "./app"
import {
	DEFAULT_BODY_SIZE_LIMIT_BYTES,
	enforceRequestBodyLimit,
	payloadTooLargeResponse,
	PayloadTooLargeError,
} from "./body-limit"
import { withLocalServiceRequestMarker } from "./local-service-request"
import { stopPipeEdge } from "$lib/server/edge"
import { startBackgroundServices } from "./startup"
import { stopVoiceListener } from "$lib/server/audio/voice-listener"
import { stopChatMessageQueue } from "$lib/server/chat/message-queue"
import { shutdownBreathing } from "$lib/server/integrations/breathing"
import { shutdownPlaybackMeter } from "$lib/server/integrations/playback-meter"
import { shutdownInputMeter } from "$lib/server/integrations/input-meter"
import { shutdownHimalaya } from "$lib/server/integrations/himalaya"
import { stopToolJobs } from "$lib/server/tools/jobs/service"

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
}

export function startClaraServer(options: StartClaraServerOptions = {}): ClaraServerHandle {
	const port = options.port ?? (Number(process.env.PORT) || 3000)
	const hostname = options.hostname ?? firstNonEmpty(process.env.HOST) ?? "0.0.0.0"
	startBackgroundServices()

	const server = serve(
		{
			fetch: async (request, env) => {
				const appRequest = withLocalServiceRequestMarker(request, env)
				try {
					await enforceRequestBodyLimit(appRequest, env, requestBodySizeLimit(appRequest))
				} catch (err) {
					if (err instanceof PayloadTooLargeError) return payloadTooLargeResponse()
					throw err
				}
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
				stopChatMessageQueue()
				await stopToolJobs()
				await shutdownHimalaya()
				shutdownPlaybackMeter()
				shutdownInputMeter()
				await stopVoiceListener()
				await shutdownBreathing()
				// Stop the pipe edge before waiting for HTTP keep-alive connections.
				await stopPipeEdge()
				await closeHttpServer()
			})()
			return closing
		},
	}
}

export function requestBodySizeLimit(request: Request): number {
	return new URL(request.url).pathname === "/api/chat/attachments"
		? Number.POSITIVE_INFINITY
		: DEFAULT_BODY_SIZE_LIMIT_BYTES
}
