import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http"
import { once } from "node:events"
import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import WebSocket, { WebSocketServer } from "ws"
import { buildPairedDevicesStore } from "./devices-test-support"
import { issuePairingToken } from "./pairing-test-support"
import { createRequestCookies } from "../../../server/cookies"
const state = vi.hoisted(() => ({ store: null as ReturnType<typeof buildPairedDevicesStore> | null }))
vi.mock("./devices", () => ({ buildPairedDevicesStore: () => state.store! }))
import {
	beginDeviceAuthentication,
	finishDeviceAuthentication,
	redeemWebHandoff,
	authenticatedDevice,
	DEVICE_COOKIE,
} from "./access-test-support"
import { startRemoteProxy } from "./proxy"

let directory: string
let backend: Server
let sockets: WebSocketServer
let gateway: Awaited<ReturnType<typeof startRemoteProxy>>
const host = "clara.example"
const secret = "test-transport-secret"
const auth = { Authorization: `Bearer ${secret}` }
interface Result {
	status: number
	headers: IncomingHttpHeaders
	text: string
}
function http(path: string, body?: string, headers: Record<string, string> = {}): Promise<Result> {
	return new Promise((resolve, reject) => {
		const req = request(
			{
				hostname: "127.0.0.1",
				port: gateway.port,
				path,
				method: body === undefined ? "GET" : "POST",
				headers: { Host: host, ...headers },
			},
			(res) => {
				let text = ""
				res.setEncoding("utf8")
				res.on("data", (chunk: string) => {
					text += chunk
				})
				res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }))
			},
		)
		req.once("error", reject)
		req.end(body)
	})
}
async function pairedCookie(user = "user-1") {
	const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
	const first = await http(
		"/api/mobile/challenge",
		JSON.stringify({
			publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
			pairingToken: issuePairingToken(user).token,
		}),
	)
	expect(first.status).toBe(200)
	const c = JSON.parse(first.text) as { id: string; message: string }
	const second = await http(
		"/api/mobile/authenticate",
		JSON.stringify({
			id: c.id,
			signature: sign("sha256", Buffer.from(c.message), keys.privateKey).toString("base64"),
		}),
	)
	expect(second.status).toBe(200)
	const handoff = (JSON.parse(second.text) as { handoff: string }).handoff
	const established = await http("/api/mobile/session", new URLSearchParams({ handoff }).toString())
	expect(established.status).toBe(303)
	const cookie = established.headers["set-cookie"]!.find((value) => value.startsWith(DEVICE_COOKIE + "="))!.split(
		";",
	)[0]
	return { cookie, keys, handoff }
}
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "clara-proxy-test-"))
	mkdirSync(join(directory, "shared"))
	state.store = buildPairedDevicesStore(directory)
	backend = createServer((req, res) => {
		void (async () => {
			const cookies = createRequestCookies(req.headers.cookie ?? null)
			let body = ""
			for await (const chunk of req) body += String(chunk)
			try {
				let data: unknown
				if (req.url === "/api/mobile/challenge")
					data = beginDeviceAuthentication(JSON.parse(body) as Record<string, unknown>)
				else if (req.url === "/api/mobile/authenticate")
					data = finishDeviceAuthentication(JSON.parse(body) as Record<string, unknown>)
				else if (req.url === "/api/mobile/session") {
					redeemWebHandoff(new URLSearchParams(body).get("handoff"), cookies)
					res.writeHead(303, { "set-cookie": cookies.responseHeaders(), Location: "/app/chat" })
					res.end()
					return
				} else if (req.url === "/events") {
					res.writeHead(200, { "Content-Type": "text/event-stream" })
					res.write("data: ready\n\n")
					return
				} else
					data = {
						body,
						path: req.url,
						user: authenticatedDevice(cookies)?.user,
						host: req.headers.host,
						service: req.headers["x-clara-service-token"],
						expectedUser: req.headers["x-clara-expected-user"],
						proxyToken: req.headers["x-clara-proxy-token"],
						localService: req.headers["x-clara-local-service-request"],
						authorization: req.headers.authorization,
					}
				res.writeHead(200, { "Content-Type": "application/json" })
				res.end(JSON.stringify(data))
			} catch (cause) {
				res.writeHead((cause as { status?: number }).status ?? 500)
				res.end("Rejected")
			}
		})()
	})
	sockets = new WebSocketServer({ server: backend })
	sockets.on("connection", (socket) => socket.on("message", (data, binary) => socket.send(data, { binary })))
	backend.listen(0, "127.0.0.1")
	await once(backend, "listening")
	const address = backend.address() as { port: number }
	gateway = await startRemoteProxy(address.port, { host, port: 0 })
})
afterEach(async () => {
	await gateway.close()
	for (const socket of sockets.clients) socket.terminate()
	sockets.close()
	backend.closeAllConnections()
	await new Promise<void>((resolve) => backend.close(() => resolve()))
	rmSync(directory, { recursive: true, force: true })
})

it("requires device authentication for the entire website; bootstrap alone grants no web access", async () => {
	for (const path of ["/app/chat", "/app/assets/app.js", "/api/auth/login", "/api/health"])
		expect((await http(path, undefined, auth)).status).toBe(401)
	expect((await http("/api/mobile/challenge", "{}")).status).toBe(400)
	expect((await http("/api/mobile/challenge", "{}", { Authorization: "Bearer invalid" })).status).toBe(400)
	const { cookie, handoff } = await pairedCookie("second-profile")
	const page = await http("/app/chat", undefined, { Cookie: cookie })
	expect(JSON.parse(page.text)).toMatchObject({ user: "second-profile", host })
	expect((await http("/api/mobile/session", new URLSearchParams({ handoff }).toString())).status).toBe(401)
})
it("forwards request bodies, keeps profile identity, and strips spoofed service credentials", async () => {
	const { cookie } = await pairedCookie()
	const result = await http("/api/upload?name=a", "binary-ish payload", {
		Cookie: cookie,
		Origin: `https://${host}`,
		"X-Clara-Service-Token": "forged-service-token",
		"X-Clara-Service-User": "another-user",
		"X-Clara-Expected-User": "user-1",
		"X-Clara-Proxy-Token": "forged-proxy-token",
		"X-Clara-Local-Service-Request": "1",
		Authorization: "Bearer forged",
	})
	expect(result.status).toBe(200)
	expect(JSON.parse(result.text)).toEqual({
		body: "binary-ish payload",
		expectedUser: "user-1",
		path: "/api/upload?name=a",
		host,
		user: "user-1",
	})
	expect(
		(await http("/api/upload", "bad origin", { Cookie: cookie, Origin: "https://another.example" })).status,
	).toBe(403)
	expect((await http("/app/chat", undefined, { Cookie: cookie, Host: "another.example" })).status).toBe(403)
})
it("supports authenticated WebSockets and closes existing connections after revocation", async () => {
	const { cookie } = await pairedCookie()
	const ws = new WebSocket(`ws://127.0.0.1:${gateway.port}/api/live`, {
		headers: { Host: host, Cookie: cookie },
		origin: `https://${host}`,
	})
	await once(ws, "open")
	const echo = once(ws, "message")
	ws.send("a live frame")
	expect(String((await echo)[0])).toBe("a live frame")
	const closed = once(ws, "close")
	const device = authenticatedDevice(createRequestCookies(cookie))!
	state.store!.revokeDevice(device.id)
	await closed
	expect((await http("/app/chat", undefined, { Cookie: cookie })).status).toBe(401)
})
it("streams responses without buffering and ends them when device authorization changes", async () => {
	const { cookie } = await pairedCookie()
	const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
		const req = request(
			{ hostname: "127.0.0.1", port: gateway.port, path: "/events", headers: { Host: host, Cookie: cookie } },
			resolve,
		)
		req.once("error", reject)
		req.end()
	})
	const first = await once(response, "data")
	expect(String(first[0])).toBe("data: ready\n\n")
	const closed = new Promise<void>((resolve) => {
		response.once("close", resolve)
		response.on("error", () => undefined)
	})
	state.store!.revokeDevice(authenticatedDevice(createRequestCookies(cookie))!.id)
	await closed
})
it("rejects WebSocket handshakes without paired identity or from another origin", async () => {
	const { cookie } = await pairedCookie()
	for (const options of [
		{ headers: { Host: host }, origin: `https://${host}` },
		{ headers: { Host: host, Cookie: cookie }, origin: "https://another.example" },
	]) {
		const ws = new WebSocket(`ws://127.0.0.1:${gateway.port}/api/live`, options)
		const status = await new Promise<number>((resolve, reject) => {
			ws.on("unexpected-response", (_, res) => {
				res.resume()
				resolve(res.statusCode!)
			})
			ws.on("open", () => reject(new Error("Unauthorized socket opened")))
			ws.on("error", () => undefined)
		})
		expect([401, 403]).toContain(status)
		ws.terminate()
	}
})
