import { createServer, type IncomingMessage } from "node:http"
import { connect as connectTls, type TLSSocket } from "node:tls"
import { existsSync, readFileSync } from "node:fs"
import { timingSafeEqual } from "node:crypto"
import { join } from "node:path"
import { WebSocketServer, type WebSocket } from "ws"
import { edgeDir } from "./identity"

export const CLOUDFLARE_PROXY_DEFAULT_PORT = 44444
export const CLOUDFLARE_PROXY_DEFAULT_PATH = "/api/pipe/ws"

interface CloudflareProxyConfigFile {
	enabled?: boolean
	host?: string
	port?: number
	path?: string
	users?: string[]
	defaultUser?: string
	bearerToken?: string
	token?: string
}

export interface CloudflareProxyConfig {
	enabled: boolean
	host: string
	port: number
	path: string
	users: string[]
	defaultUser: string
	bearerToken: string
}

export interface CloudflareProxyState {
	running: boolean
	host: string | null
	port: number | null
	path: string | null
	defaultUser: string | null
}

export interface CloudflareProxyHandle {
	port: number
	close(): Promise<void>
}

let active: CloudflareProxyHandle | null = null
let activeConfig: CloudflareProxyConfig | null = null

export function cloudflareProxyConfigPath(): string {
	return join(edgeDir(), "cloudflare-proxy.json")
}

export function loadCloudflareProxyConfig(): CloudflareProxyConfig | null {
	const path = cloudflareProxyConfigPath()
	if (!existsSync(path)) return null
	const parsed = JSON.parse(readFileSync(path, "utf8")) as CloudflareProxyConfigFile
	const enabled = parsed.enabled !== false
	const host = parsed.host?.trim()
	const port = parsed.port ?? CLOUDFLARE_PROXY_DEFAULT_PORT
	const routePath = parsed.path?.trim() ?? CLOUDFLARE_PROXY_DEFAULT_PATH
	const bearerToken = (parsed.bearerToken ?? parsed.token)?.trim()
	const users = (parsed.users ?? []).map((user) => user.trim()).filter(Boolean)
	const defaultUser = (parsed.defaultUser?.trim() ?? users[0] ?? "").trim()
	if (!enabled) return null
	if (!host) throw new Error("cloudflare proxy host is missing")
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("cloudflare proxy port is invalid")
	if (!routePath.startsWith("/")) throw new Error("cloudflare proxy path must start with /")
	if (!bearerToken) throw new Error("cloudflare proxy bearer token is missing")
	if (users.length === 0) throw new Error("cloudflare proxy users are missing")
	if (!users.includes(defaultUser)) throw new Error("cloudflare proxy defaultUser must be in users")
	return { enabled, host, port, path: routePath, users, defaultUser, bearerToken }
}

export function cloudflareProxyState(): CloudflareProxyState {
	return {
		running: active !== null,
		host: activeConfig?.host ?? null,
		port: active?.port ?? null,
		path: activeConfig?.path ?? null,
		defaultUser: activeConfig?.defaultUser ?? null,
	}
}

export function publicCloudflarePipeUrl(config: CloudflareProxyConfig): string {
	return `wss://${config.host}${config.path}`
}

export function startCloudflareProxy(pipePort: number, config = loadCloudflareProxyConfig()): CloudflareProxyState {
	if (active) return cloudflareProxyState()
	if (!config) return cloudflareProxyState()

	const server = createServer((_, response) => {
		response.writeHead(404, { "content-length": "0" })
		response.end()
	})
	const wss = new WebSocketServer({ noServer: true })
	const sockets = new Set<WebSocket>()
	const upstreams = new Set<TLSSocket>()

	wss.on("connection", (ws) => {
		const upstream = connectTls({
			host: "127.0.0.1",
			port: pipePort,
			rejectUnauthorized: false,
		})
		sockets.add(ws)
		upstreams.add(upstream)

		const closeBoth = () => {
			sockets.delete(ws)
			upstreams.delete(upstream)
			if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close()
			upstream.destroy()
		}

		ws.on("message", (data, isBinary) => {
			if (!isBinary) {
				closeBoth()
				return
			}
			const chunk = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
			upstream.write(chunk)
		})
		ws.on("close", closeBoth)
		ws.on("error", closeBoth)
		upstream.on("data", (chunk) => {
			if (ws.readyState === ws.OPEN) ws.send(chunk)
		})
		upstream.on("close", closeBoth)
		upstream.on("error", closeBoth)
	})

	server.on("upgrade", (request, socket, head) => {
		if (!authorized(request, config)) {
			socket.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
			socket.destroy()
			return
		}
		wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request))
	})

	server.listen(config.port, "127.0.0.1")
	active = {
		port: config.port,
		close: () =>
			new Promise<void>((resolve) => {
				for (const ws of sockets) ws.close()
				for (const upstream of upstreams) upstream.destroy()
				wss.close(() => server.close(() => resolve()))
			}),
	}
	activeConfig = config
	return cloudflareProxyState()
}

export async function stopCloudflareProxy(): Promise<void> {
	const server = active
	active = null
	activeConfig = null
	if (server) await server.close().catch(() => undefined)
}

function authorized(request: IncomingMessage, config: CloudflareProxyConfig): boolean {
	const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`)
	if (url.pathname !== config.path) return false
	const user = singleHeader(request.headers["x-clara-user"])
	const auth = singleHeader(request.headers.authorization)
	if (!user || !config.users.includes(user)) return false
	return constantEquals(auth ?? "", `Bearer ${config.bearerToken}`)
}

function singleHeader(value: string | string[] | undefined): string | null {
	if (Array.isArray(value)) return value.length === 1 ? value[0] : null
	return value ?? null
}

function constantEquals(a: string, b: string): boolean {
	const left = Buffer.from(a)
	const right = Buffer.from(b)
	if (left.length !== right.length) return false
	return timingSafeEqual(left, right)
}
