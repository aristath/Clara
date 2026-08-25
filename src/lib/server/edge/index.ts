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
import { getBoxIdentity, pipeQrPayload } from "./identity"
import { issuePairingToken } from "./pairing"
import { startPipeServer, PIPE_DEFAULT_PORT, type PipeServer } from "./pipe-server"
import { startTorSupervisor, stopTorSupervisor, torState } from "./tor"

let active: PipeServer | null = null

export function pipeState(): { running: boolean; port: number | null; onion: string | null } {
	const tor = torState()
	return { running: active !== null, port: active?.port ?? null, onion: tor.onionAddress }
}

/** Start the pipe edge if the setting allows. Idempotent. */
export function startPipeEdge(): void {
	if (active) return
	const settings = loadDeviceSettings()
	if (settings.pipe?.enabled === false) {
		emitActivity({ type: "edge.disabled", reason: "pipe.enabled=false" })
		return
	}
	const port = typeof settings.pipe?.port === "number" ? settings.pipe.port : PIPE_DEFAULT_PORT
	startPipeServer(port)
		.then((server) => {
			active = server
			emitActivity({
				type: "edge.ready",
				port: server.port,
				rungs: ["tor"],
				pubkey: getBoxIdentity().publicKeyBase64,
			})
			// The pipe listener is loopback-only. Tor is the sole externally
			// reachable transport; readiness/health arrive via edge.tor.* events.
			startTorSupervisor(server.port, {
				onEvent: (type, payload) => emitActivity({ type, ...payload }),
			})
		})
		.catch((err) => {
			emitActivity({
				type: "edge.failed",
				port,
				error: err instanceof Error ? err.message : String(err),
			})
		})
}

export async function stopPipeEdge(): Promise<void> {
	if (!active) return
	const server = active
	active = null
	await server.close().catch(() => undefined)
	await stopTorSupervisor()
}

/**
 * The QR payload for the web Connect screen (QR pairing): mints a one-time
 * token bound to the web session's user, so scanning is the whole pairing
 * interaction. Returns null when the pipe isn't serving.
 */
export function currentQrPayload(userId: string): string | null {
	const state = pipeState()
	if (!state.port || !state.onion) return null
	const { token, expiresAt } = issuePairingToken(userId)
	return pipeQrPayload(state.port, { onion: state.onion, token, expiresAt })
}
