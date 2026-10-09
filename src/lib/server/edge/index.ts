/**
 * Pipe edge — box-side entry point.
 *
 * Wires the pipe pieces: device identity (Ed25519 + cert), the paired-device
 * registry (app DB), and the TLS pipe server. Gated by the `pipe` device
 * setting (absent = enabled, soulUpdate pattern) — read at start time, so
 * disabling it is a settings change + service restart.
 */

import { loadDeviceSettings } from "$lib/server/core/settings"
import { emitActivity } from "$lib/server/observability/activity"
import { getBoxIdentity, pipeCloudflareQrPayload } from "./identity"
import { issuePairingToken } from "./pairing"
import { startPipeServer, PIPE_DEFAULT_PORT, type PipeServer } from "./pipe-server"
import {
	cloudflareProxyState,
	publicCloudflarePipeUrl,
	startCloudflareProxy,
	stopCloudflareProxy,
	loadCloudflareProxyConfig,
} from "./cloudflare-proxy"

let active: PipeServer | null = null
let starting: Promise<void> | null = null
let stopping = false

export function pipeState(): {
	running: boolean
	port: number | null
	cloudflare: ReturnType<typeof cloudflareProxyState>
} {
	return {
		running: active !== null,
		port: active?.port ?? null,
		cloudflare: cloudflareProxyState(),
	}
}

/** Start the pipe edge if the setting allows. Idempotent. */
export function startPipeEdge(): void {
	if (active || starting) return
	stopping = false
	const settings = loadDeviceSettings()
	if (settings.pipe?.enabled === false) {
		emitActivity({ type: "edge.disabled", reason: "pipe.enabled=false" })
		return
	}
	const port = typeof settings.pipe?.port === "number" ? settings.pipe.port : PIPE_DEFAULT_PORT
	starting = startPipeServer(port)
		.then(async (server) => {
			if (stopping) {
				await server.close()
				return
			}
			active = server
			let cloudflare = cloudflareProxyState()
			try {
				cloudflare = startCloudflareProxy(server.port)
			} catch (err) {
				emitActivity({
					type: "edge.cloudflare.failed",
					error: err instanceof Error ? err.message : String(err),
				})
			}
			emitActivity({
				type: "edge.ready",
				port: server.port,
				rungs: cloudflare.running ? ["cloudflare"] : [],
				pubkey: getBoxIdentity().publicKeyBase64,
			})
		})
		.catch((err) => {
			emitActivity({
				type: "edge.failed",
				port,
				error: err instanceof Error ? err.message : String(err),
			})
		})
		.finally(() => {
			starting = null
		})
}

export async function stopPipeEdge(): Promise<void> {
	stopping = true
	await starting
	const server = active
	active = null
	if (server) await server.close().catch(() => undefined)
	await stopCloudflareProxy()
}

/**
 * The QR payload for the web Connect screen (QR pairing): mints a one-time
 * token bound to the web session's user, so scanning is the whole pairing
 * interaction. Returns null when the pipe isn't serving.
 */
export function currentQrPayload(userId: string): string | null {
	const state = pipeState()
	if (!state.port) return null
	const { token, expiresAt } = issuePairingToken(userId)
	const cloudflare = loadCloudflareProxyConfig()
	if (cloudflare && state.cloudflare.running) {
		return pipeCloudflareQrPayload({
			url: publicCloudflarePipeUrl(cloudflare),
			user: cloudflare.defaultUser,
			bearerToken: cloudflare.bearerToken,
			token,
			expiresAt,
		})
	}
	return null
}
