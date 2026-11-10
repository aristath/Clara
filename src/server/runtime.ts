import { legacyHelperHost, setLegacyHelperReady } from "./legacy-lifecycle"
import { domainQueryAsync, registerExecutionHost } from "../lib/server/core/domain-client"
import runtime from "../lib/server/core/runtime-config.ts"
import { createAdaptorServer, type ServerType, type HttpBindings, type Http2Bindings } from "@hono/node-server"
import { app } from "./app"
import {
	DEFAULT_BODY_SIZE_LIMIT_BYTES,
	enforceRequestBodyLimit,
	payloadTooLargeResponse,
	PayloadTooLargeError,
} from "./body-limit"
import {
	isOwnerRequest,
	isPrivateServer,
	trustedIdentity,
	withLocalServiceRequestMarker,
} from "./local-service-request"
import { join } from "node:path"
import { CLARA_DIR } from "../lib/server/core/paths"
import { authCall } from "../lib/server/core/auth-engine"
import { listenPrivate } from "./private-listener"
import { ownerEffect } from "./owner-effects"
import { startBackgroundServices, stopBackgroundServices } from "./startup"
import { attachAppWebSockets } from "./app-websockets"

export interface ClaraServerHandle {
	server: ServerType
	socketPath: string
	close: () => Promise<void>
	playbooksDrained: Promise<void>
}

export interface StartClaraServerOptions {
	socketPath?: string
	publicPort?: number
	log?: boolean
	backgroundServices?: boolean
}

export async function startClaraServer(options: StartClaraServerOptions = {}): Promise<ClaraServerHandle> {
	const socketPath = options.socketPath ?? join(CLARA_DIR, "legacy-core.sock")
	let shuttingDown = false

	const server = createAdaptorServer({
		fetch: (request, env) =>
			privateApplicationRequest(request, env, isPrivateServer(server), (request) =>
				shuttingDown ? new Response("Clara is shutting down", { status: 503 }) : app.fetch(request),
			),
		autoCleanupIncoming: true,
	})
	await listenPrivate(server, socketPath)
	if (options.log !== false) console.log(`Clara private Core listening on ${socketPath}`)

	const closeSockets = attachAppWebSockets(server)
	const background = options.backgroundServices !== false
	let startupRetry: ReturnType<typeof setTimeout> | undefined
	const start = async () => {
		if (shuttingDown) return
		try {
			registerExecutionHost()
			// A data-only observation handshake avoids initializing auth here and lets
			// private callbacks answer while the public host is still starting.
			authCall("observe")
			setLegacyHelperReady(true)
			if (background) {
				const reply = await domainQueryAsync({
					domain: "playbook-queue",
					command: "resume-helper",
					helperHost: legacyHelperHost,
				})
				if (reply.error) throw new Error(reply.error)
			}
			if (shuttingDown) return
		} catch {
			if (shuttingDown) return
			startupRetry = setTimeout(() => {
				void start()
			}, 250)
			startupRetry.unref()
			return
		}
		if (background) startBackgroundServices(options.publicPort ?? runtime.server.port)
	}
	void start()
	let closing: Promise<void> | null = null
	const playbooksDrained = Promise.withResolvers<void>()
	const closeHttpServer = () =>
		new Promise<void>((resolve, reject) => {
			server.close((err?: Error) => {
				if (err) reject(err)
				else resolve()
			})
		})

	return {
		server,
		socketPath,
		playbooksDrained: playbooksDrained.promise,
		close: () => {
			closing ??= (async () => {
				shuttingDown = true
				setLegacyHelperReady(false)
				clearTimeout(startupRetry)
				closeSockets()
				// Reject new application requests above, but leave private owner effects
				// reachable while native-backed callbacks settle accepted work.
				const results = await Promise.allSettled([
					background ? stopBackgroundServices(playbooksDrained.resolve) : Promise.resolve(),
				])
				playbooksDrained.resolve()
				const httpClosed = closeHttpServer()
				// Close persistent SSE/stream connections as well as idle keep-alives.
				if ("closeAllConnections" in server) server.closeAllConnections()
				results.push(...(await Promise.allSettled([httpClosed])))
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

/** The private application boundary is shared with controlled HTTP fixtures. */
export async function privateApplicationRequest(
	request: Request,
	env: HttpBindings | Http2Bindings,
	privateTransport: boolean,
	application: (request: Request, env: HttpBindings | Http2Bindings) => unknown,
): Promise<unknown> {
	const effectRequest = new URL(request.url).pathname === "/_clara/effects"
	if (effectRequest && !isOwnerRequest(request, privateTransport))
		return Response.json({ error: "Private owner request required" }, { status: 403 })
	const appRequest = withLocalServiceRequestMarker(request, env, privateTransport)
	try {
		if (!trustedIdentity(appRequest))
			await enforceRequestBodyLimit(appRequest, env, requestBodySizeLimit(appRequest))
	} catch (error) {
		if (error instanceof PayloadTooLargeError) return payloadTooLargeResponse()
		throw error
	}
	if (effectRequest) return ownerEffect(appRequest)
	return application(appRequest, env)
}
