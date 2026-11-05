import { EXPECTED_USER_HEADER } from "../../../../packages/clara-shared/src/client"
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import { createRequestCookies } from "../../../server/cookies"
import { authenticatedDevice } from "./access"

export interface RemoteProxyConfig {
	host: string
	port: number
}
const bootstrap = new Set(["/api/mobile/challenge", "/api/mobile/authenticate"])

function cookies(request: IncomingMessage) {
	return createRequestCookies(request.headers.cookie ?? null)
}
function path(request: IncomingMessage): string | null {
	const value = request.url ?? "/"
	return value.startsWith("/") && !value.startsWith("//") ? new URL(value, "http://loopback").pathname : null
}
function headers(request: IncomingMessage, host: string) {
	const result = { ...request.headers }
	for (const key of Object.keys(result))
		if (
			key === "authorization" ||
			key === "connection" ||
			key === "upgrade" ||
			key === "transfer-encoding" ||
			(key.startsWith("x-clara-") && key !== EXPECTED_USER_HEADER.toLowerCase()) ||
			key.startsWith("x-forwarded-") ||
			key === "forwarded"
		)
			delete result[key]
	result.host = host
	result["x-forwarded-proto"] = "https"
	return result
}
/** Same tunnel, same loopback port; regular web requests replace the binary companion transport. */
export async function startRemoteProxy(targetPort: number, config: RemoteProxyConfig) {
	const streams = new Set<{ request: IncomingMessage; close: () => void }>()
	const connections = new Set<Socket>()
	const attempts = new Map<string, { expires: number; count: number }>()
	const admitBootstrap = (request: IncomingMessage): boolean => {
		const now = Date.now()
		const forwarded = request.headers["cf-connecting-ip"]
		const peer =
			typeof forwarded === "string" && forwarded.length <= 64 && /^[0-9a-fA-F:.]+$/.test(forwarded)
				? forwarded
				: (request.socket.remoteAddress ?? "loopback")
		if (attempts.size >= 4096) for (const [key, value] of attempts) if (value.expires <= now) attempts.delete(key)
		let entry = attempts.get(peer)
		if (!entry || entry.expires <= now) {
			if (!entry && attempts.size >= 4096) return false
			entry = { expires: now + 60_000, count: 0 }
			attempts.set(peer, entry)
		}
		return ++entry.count <= 120
	}

	const observe = (request: IncomingMessage, close: () => void) => {
		const stream = { request, close }
		streams.add(stream)
		return () => streams.delete(stream)
	}
	const reject = (response: ServerResponse, code: number) => {
		response.writeHead(code, { "Cache-Control": "no-store" })
		response.end(code === 401 ? "Pair this device to access Clara" : "Request rejected")
	}
	const server = createServer((request, response) => {
		const pathname = path(request)
		if (!pathname || request.headers.host !== config.host) return reject(response, 403)
		const native = bootstrap.has(pathname) && request.method === "POST"
		const handoff = pathname === "/api/mobile/session" && request.method === "POST"
		if ((native || handoff) && Number(request.headers["content-length"] ?? 0) > 4096) return reject(response, 413)
		if ((native || handoff) && !admitBootstrap(request)) return reject(response, 429)

		if (!native && !handoff) {
			if (!authenticatedDevice(cookies(request))) return reject(response, 401)
			if (!["GET", "HEAD"].includes(request.method ?? "") && request.headers.origin !== `https://${config.host}`)
				return reject(response, 403)
		}
		const upstream = httpRequest(
			{
				hostname: "127.0.0.1",
				port: targetPort,
				method: request.method,
				path: request.url,
				headers: headers(request, config.host),
			},
			(incoming) => {
				response.writeHead(incoming.statusCode ?? 502, incoming.headers)
				incoming.on("error", () => response.destroy())
				incoming.pipe(response)
			},
		)
		const unobserve =
			!native && !handoff
				? observe(request, () => {
						upstream.destroy()
						response.destroy()
					})
				: () => undefined
		response.once("close", () => {
			unobserve()
			upstream.destroy()
		})
		upstream.once("error", () => {
			if (!response.headersSent) reject(response, 502)
			else response.destroy()
		})
		request.on("error", () => upstream.destroy())
		request.pipe(upstream)
	})
	server.on("connection", (socket) => {
		connections.add(socket)
		socket.once("close", () => connections.delete(socket))
	})
	server.on("upgrade", (request, client, head) => {
		const rejectUpgrade = (status: number) =>
			client.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
		if (
			!path(request) ||
			request.headers.host !== config.host ||
			request.headers.origin !== `https://${config.host}`
		)
			return rejectUpgrade(403)
		if (!authenticatedDevice(cookies(request))) return rejectUpgrade(401)
		const upstream = httpRequest({
			hostname: "127.0.0.1",
			port: targetPort,
			method: "GET",
			path: request.url,
			headers: { ...headers(request, config.host), connection: "Upgrade", upgrade: "websocket" },
		})
		let upstreamSocket: Socket | null = null
		const unobserve = observe(request, () => {
			upstream.destroy()
			upstreamSocket?.destroy()
			client.destroy()
		})
		client.once("close", () => {
			unobserve()
			upstream.destroy()
			upstreamSocket?.destroy()
		})
		client.once("error", () => {
			upstream.destroy()
			upstreamSocket?.destroy()
		})
		upstream.once("upgrade", (response, socket, upstreamHead) => {
			upstreamSocket = socket
			const lines = response.rawHeaders.reduce<string[]>(
				(all, entry, index, raw) => (index % 2 ? all : [...all, `${entry}: ${raw[index + 1]}`]),
				[],
			)
			client.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("\r\n")}\r\n\r\n`)
			if (upstreamHead.length) client.write(upstreamHead)
			if (head.length) socket.write(head)
			socket.once("error", () => client.destroy())
			socket.pipe(client)
			client.pipe(socket)
		})
		upstream.once("response", (response) => {
			response.resume()
			rejectUpgrade(response.statusCode ?? 502)
		})
		upstream.once("error", () => client.destroy())
		upstream.end()
	})
	// Revoke/expiry also ends already-open subscriptions and HTTP streams.
	const timer = setInterval(() => {
		for (const stream of streams) if (!authenticatedDevice(cookies(stream.request))) stream.close()
	}, 1000)
	timer.unref()
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(config.port, "127.0.0.1", resolve)
	}).catch((error: unknown) => {
		clearInterval(timer)
		throw error
	})
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Remote proxy did not open a TCP port")
	return {
		port: address.port,
		close: () =>
			new Promise<void>((resolve, reject) => {
				clearInterval(timer)
				for (const socket of connections) socket.destroy()
				server.close((error) => (error ? reject(error) : resolve()))
			}),
	}
}
