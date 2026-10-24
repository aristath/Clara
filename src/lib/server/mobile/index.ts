import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { emitActivity } from "../observability/activity"
import { issuePairingToken } from "./pairing"
import { startRemoteProxy, type RemoteProxyConfig } from "./proxy"

let active: Awaited<ReturnType<typeof startRemoteProxy>> | null = null
let starting: Promise<void> | null = null
let stopping = false
let host: string | null = null
/** Reuse the existing tunnel's origin service and loopback port. No tunnel provisioning happens here. */
export function loadRemoteAccessConfig(): RemoteProxyConfig | null {
	const path = join(CLARA_DIR, "edge", "cloudflare-proxy.json")
	if (!existsSync(path)) return null
	const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
	if (value.enabled === false) return null
	if (typeof value.host !== "string" || !/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(value.host))
		throw new Error("Remote hostname is invalid")
	const origin = new URL(`https://${value.host}`)
	const port = value.port ?? 44444
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
		throw new Error("Remote proxy port is invalid")
	return { host: origin.host, port }
}
export function mobileAccessState() {
	return { enabled: active !== null, host, port: active?.port ?? null }
}
export function startMobileAccess(corePort: number): void {
	if (active || starting) return
	stopping = false
	starting = (async () => {
		try {
			const config = loadRemoteAccessConfig()
			if (!config) return
			const server = await startRemoteProxy(corePort, config)
			if (stopping) {
				await server.close()
				return
			}
			active = server
			host = config.host
			emitActivity({ type: "mobile.ready", port: server.port, host })
		} catch {
			emitActivity({ type: "mobile.failed", error: "Could not start authenticated remote web access" })
		}
	})().finally(() => {
		starting = null
	})
}
export async function stopMobileAccess(): Promise<void> {
	stopping = true
	await starting
	const server = active
	active = null
	host = null
	await server?.close()
}
export function currentQrPayload(userId: string): string | null {
	if (!active || !host) return null
	const { token, expiresAt } = issuePairingToken(userId)
	return `clara://pair?${new URLSearchParams({ url: `https://${host}`, token, exp: String(expiresAt) })}`
}
