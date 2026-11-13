import { startTestModelServer } from "./test-model-server"
import testConfig from "../../tests/config.ts"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https"
import { request as forward, createServer as createHttpServer } from "node:http"
import { connect } from "node:net"
import { once } from "node:events"
import { createRequire } from "node:module"
import { generateKeyPairSync, sign } from "node:crypto"
import { beforeAll, afterAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { Server as ServerType } from "node:http"

// Real Core, built website, paired cookies, and authenticated HTTP/WebSocket proxy.
// The outer TLS hop is a local equivalent of the existing Cloudflare tunnel.
let modelServer: Awaited<ReturnType<typeof startTestModelServer>>
let directory: string, origin: string, core: ServerType, tls: HttpsServer, browser: Browser
let gateway: { port: number }
let successfulProofs = 0
let unavailable = false
let holdPush = false
const pushReplies: { binding: string; release: () => void }[] = []
let clock = 0
const fixtureDirectory = testConfig.wrapperFixtureDirectory
const contexts: BrowserContext[] = []

let coreUrl: string

beforeAll(async () => {
	directory = join(mkdtempSync(join(tmpdir(), "clara-wrapper-web-")), ".clara")
	mkdirSync(directory, { recursive: true })
	mkdirSync(join(directory, "shared"), { recursive: true })
	writeFileSync(join(directory, "shared/service-auth.json"), JSON.stringify({ token: "frontdoor-fixture" }))
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: directory,
		SHARED_DIR: join(directory, "shared"),
		USERS_DIR: join(directory, "users"),
		PLAYBOOKS_DIR: join(directory, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	const users = await import("$lib/server/core/users")
	const { seedProfiles } = await import("./test-profiles")
	await seedProfiles([
		{ id: "user-1", label: "John" },
		{ id: "user-2", label: "Mary" },
	])

	const { serve, advanceTestClock } = await import("./test-server")

	const wrapperFileFixture = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Wrapper file fixture</title>
 <h1>Selected file handoffs</h1><label for="file">Choose fixture file</label><input id="file" type="file" accept="text/plain" aria-label="Choose fixture file"><button id="upload">Upload selected file</button><p id="result"></p>
 <a href="/wrapper-file-test/download" download>Save HTTP file</a><button id="blob">Save JSON export</button><button id="logout">Log out of Clara</button>
 <script>
 document.querySelector('#upload').onclick=async()=>{const data=new FormData();data.set('file',document.querySelector('#file').files[0]);const response=await fetch('/api/assets',{method:'POST',body:data});const saved=await response.json();document.querySelector('#result').textContent=response.ok?'Uploaded '+saved.filename:'Upload failed';};
 document.querySelector('#blob').onclick=()=>{const url=URL.createObjectURL(new Blob(['{"fixture":"exact displayed JSON"}'],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download='wrapper-export.json';link.click();};
 document.querySelector('#logout').onclick=async()=>{const response=await fetch('/api/auth/logout',{method:'POST'});if(response.ok)location.reload();};
 </script>`
	const service = (user: string) => ({ "x-clara-service-token": "frontdoor-fixture", "x-clara-service-user": user })
	const qr = createRequire(join(process.cwd(), "apps/clara-ui/package.json"))("qrcode") as {
		toBuffer: (text: string, opts: { width: number; margin: number }) => Promise<Buffer>
	}
	const certificate = join(process.cwd(), "apps/clara-app/fixtures/tls")
	tls = createHttpsServer(
		{
			key: readFileSync(join(certificate, "localhost-key.pem")),
			cert: readFileSync(join(certificate, "localhost-cert.pem")),
		},
		(req, res) => {
			void (async () => {
				const url = new URL(req.url ?? "/", origin)
				if (url.pathname.startsWith("/__fixture/")) {
					res.setHeader("Cache-Control", "no-store")
					if (url.pathname === "/__fixture/qr") {
						const user = url.searchParams.get("user") === "user-2" ? "user-2" : "user-1"
						const { payload } = (await (
							await fetch(coreUrl + "/api/mobile/qr", { headers: service(user) })
						).json()) as { payload: string }
						if (!payload) throw new Error("Local mobile pairing is unavailable")
						const encoded = await qr.toBuffer(payload, { width: 200, margin: 4 })
						const { PNG } = createRequire(join(process.cwd(), "apps/clara-ui/package.json"))("pngjs") as {
							PNG: {
								new (opts: { width: number; height: number }): {
									width: number
									height: number
									data: Buffer
								}
								sync: {
									read: (bytes: Buffer) => { width: number; height: number; data: Buffer }
									write: (value: { width: number; height: number; data: Buffer }) => Buffer
								}
							}
						}
						const code = PNG.sync.read(encoded),
							canvas = new PNG({ width: 640, height: 480 })
						canvas.data.fill(255)
						const x = 50,
							y = Math.floor((480 - code.height) / 2)
						for (let row = 0; row < code.height; row++)
							code.data.copy(
								canvas.data,
								((row + y) * 640 + x) * 4,
								row * code.width * 4,
								(row + 1) * code.width * 4,
							)
						const png = PNG.sync.write(canvas)
						if (fixtureDirectory) writeFileSync(join(fixtureDirectory, "camera-qr.png"), png)
						res.setHeader("Content-Type", "application/json")
						res.end(JSON.stringify({ payload, user }))
						return
					}
					if (url.pathname === "/__fixture/revoke") {
						const user = url.searchParams.get("user") ?? "user-1"
						const revoked = await fetch(coreUrl + "/api/mobile/devices", {
							method: "POST",
							headers: service(user),
						})
						if (!revoked.ok) throw new Error("Native device revocation failed")
						res.end(await revoked.text())
						return
					}
					if (url.pathname === "/__fixture/auth-count") {
						res.end(JSON.stringify({ count: successfulProofs }))
						return
					}
					if (url.pathname === "/__fixture/advance") {
						clock += 3600001
						vi.useFakeTimers({ toFake: ["Date"] })
						vi.setSystemTime(await advanceTestClock(core, 3600001))
						res.end(JSON.stringify({ advanced: clock }))
						return
					}
					if (url.pathname === "/__fixture/availability") {
						unavailable = url.searchParams.get("online") === "false"
						res.end("ok")
						return
					}
					if (url.pathname === "/__fixture/push") {
						const command = url.searchParams.get("command")
						if (command === "hold") holdPush = true
						if (command === "release") pushReplies[Number(url.searchParams.get("index"))]?.release()
						if (command === "stop") {
							holdPush = false
							for (const reply of pushReplies) reply.release()
						}
						res.end(JSON.stringify({ bindings: pushReplies.map((reply) => reply.binding) }))
						return
					}
					res.writeHead(404)
					res.end()
					return
				}
				if (unavailable) {
					res.writeHead(503)
					res.end("Fixture disconnected")
					return
				}
				const upstream = forward(
					{
						hostname: "127.0.0.1",
						port: gateway.port,
						path: req.url,
						method: req.method,
						headers: req.headers,
					},
					(incoming) => {
						if (url.pathname === "/api/mobile/authenticate" && incoming.statusCode === 200)
							successfulProofs++
						if (holdPush && req.method === "POST" && url.pathname === "/api/push/subscriptions") {
							// Hold only the reply after the real native owner accepted registration.
							const chunks: Buffer[] = []
							incoming.on("data", (chunk: Buffer) => chunks.push(chunk))
							incoming.on("end", () => {
								const body = Buffer.concat(chunks)
								pushReplies.push({
									binding: (JSON.parse(body.toString()) as { binding: string }).binding,
									release: () => {
										if (res.writableEnded) return
										res.writeHead(incoming.statusCode ?? 502, incoming.headers)
										res.end(body)
									},
								})
							})
							return
						}
						res.writeHead(incoming.statusCode ?? 502, incoming.headers)
						incoming.pipe(res)
					},
				)
				upstream.on("error", () => {
					res.writeHead(502)
					res.end()
				})
				res.on("close", () => upstream.destroy())
				req.pipe(upstream)
			})().catch(() => {
				res.writeHead(500)
				res.end("Fixture failed")
			})
		},
	)
	await new Promise<void>((resolve) => tls.listen(0, "127.0.0.1", resolve))
	const address = tls.address()
	if (!address || typeof address === "string") throw new Error("TLS fixture did not bind")
	origin = `https://localhost:${address.port}`
	const probe = createHttpServer()
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve))
	const probeAddress = probe.address()
	if (!probeAddress || typeof probeAddress === "string") throw new Error("Proxy port did not bind")
	const proxyPort = probeAddress.port
	await new Promise<void>((resolve) => probe.close(() => resolve()))
	mkdirSync(join(directory, "edge"), { recursive: true })
	writeFileSync(
		join(directory, "edge", "cloudflare-proxy.json"),
		JSON.stringify({ host: new URL(origin).host, port: proxyPort, enabled: true }),
	)
	const corePort = await new Promise<number>((resolve) => {
		core = serve(
			{
				port: 0,
				hostname: "127.0.0.1",
				wrapperFileFixture,
			},
			(info) => resolve(info.port),
			true,
		)
	})
	// Seed conversations only after their authoritative Core socket is ready.
	const { createChatSession, appendChatMessage } = await import("$lib/server/chat/sessions")
	for (const user of ["user-1", "user-2"])
		users.runWithUserContext(user, () => {
			const chat = createChatSession(`Fixture ${user} chat`)
			appendChatMessage(chat.id, "assistant", `Private fixture message for ${user}`)
		})
	coreUrl = `http://127.0.0.1:${corePort}`
	gateway = { port: proxyPort }
	await vi.waitFor(async () => {
		const state = await fetch(coreUrl + "/api/mobile/status", { headers: service("user-1") })
		expect(await state.json()).toMatchObject({ enabled: true, port: proxyPort })
	})

	tls.on("upgrade", (request, socket, head) => {
		const upstream = connect(gateway.port, "127.0.0.1", () => {
			upstream.write(
				`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n` +
					Object.entries(request.headers)
						.map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : value}`)
						.join("\r\n") +
					"\r\n\r\n",
			)
			if (head.length) upstream.write(head)
			socket.pipe(upstream)
			upstream.pipe(socket)
		})
		upstream.on("error", () => socket.destroy())
		socket.on("error", () => upstream.destroy())
		socket.on("close", () => upstream.destroy())
	})
	modelServer = await startTestModelServer(async (_input, response) => {
		await new Promise((resolve) => setTimeout(resolve, 100))
		response.end('data: {"choices":[{"index":0,"delta":{"content":"Local fixture reply"}}]}\n\ndata: [DONE]\n\n')
	})
	const { saveDeviceSettings, loadDeviceSettings } = await import("$lib/server/core/settings-test-support")
	await saveDeviceSettings({
		...loadDeviceSettings(),
		llmBaseUrl: modelServer.baseUrl,
		defaultModel: "e2e-model",
		memoryContext: { enabled: false },
		mcpServers: [],
	})
	browser = await chromium.launch({ headless: true })
	if (fixtureDirectory) {
		mkdirSync(fixtureDirectory, { recursive: true })
	}
})

afterAll(async () => {
	vi.useRealTimers()
	for (const context of contexts) await context.close()
	await browser?.close()
	if (tls) {
		tls.closeAllConnections()
		await new Promise<void>((resolve) => tls.close(() => resolve()))
	}
	if (core) {
		if ("closeAllConnections" in core) core.closeAllConnections()
		await new Promise<void>((resolve) => core.close(() => resolve()))
	}
	await modelServer?.close()
	if (directory) rmSync(join(directory, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})
async function paired(user: string) {
	const context = await browser.newContext({ ignoreHTTPSErrors: true })
	contexts.push(context)
	const qrResponse = await context.request.get(`${origin}/__fixture/qr?user=${user}`)
	const { payload } = (await qrResponse.json()) as { payload: string }
	const token = new URL(payload).searchParams.get("token")!
	const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
	const challenge = await context.request.post(`${origin}/api/mobile/challenge`, {
		data: {
			publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
			pairingToken: token,
			label: `Browser ${user}`,
		},
	})
	expect(challenge.status()).toBe(200)
	const proof = (await challenge.json()) as { id: string; message: string }
	const auth = await context.request.post(`${origin}/api/mobile/authenticate`, {
		data: {
			id: proof.id,
			signature: sign("sha256", Buffer.from(proof.message), keys.privateKey).toString("base64"),
		},
	})
	expect(auth.status()).toBe(200)
	const handoff = (await auth.json()) as { handoff: string }
	const session = await context.request.post(`${origin}/api/mobile/session`, {
		form: { handoff: handoff.handoff },
		maxRedirects: 0,
	})
	expect(session.status()).toBe(303)
	return { context, payload, handoff: handoff.handoff, keys }
}
it("loads the actual website for the QR profile, isolates users and preserves navigation after reload", async () => {
	const { context } = await paired("user-2")
	const status = await context.request.get(`${origin}/api/auth/status`)
	expect(await status.json()).toMatchObject({ authenticated: true, activeUserId: "user-2" })
	const actualQr = await context.request.get(`${origin}/api/mobile/qr`)
	expect(actualQr.status()).toBe(200)
	const generated = new URL(((await actualQr.json()) as { payload: string }).payload)
	expect([...generated.searchParams.keys()].sort()).toEqual(["exp", "token", "url"])
	expect(generated.searchParams.get("url")).toBe(origin)
	for (const path of ["/api/auth/login", "/api/users/active"]) {
		expect(
			(
				await context.request.post(origin + path, {
					headers: { Origin: origin },
					data: { userId: "user-1", pin: "0000" },
				})
			).status(),
		).toBe(403)
	}
	const page = await context.newPage()
	await page.goto(`${origin}/app/chat`, { waitUntil: "domcontentloaded" })
	await page.getByText("Private fixture message for user-2", { exact: true }).waitFor()
	expect(await page.getByText("Private fixture message for user-1", { exact: true }).count()).toBe(0)
	expect(page.url()).not.toContain("handoff")
	await page.reload()
	await page.getByText("Private fixture message for user-2", { exact: true }).waitFor()

	const stream = await page.evaluate(async () => {
		const sessions = (await (await fetch("/api/sessions")).json()) as { id: string }[]
		const response = await fetch("/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				sessionId: sessions[0].id,
				messages: [{ role: "user", content: "Local fixture only" }],
			}),
		})
		const reader = response.body!.getReader()
		let text = ""
		let chunks = 0
		while (true) {
			const part = await reader.read()
			if (part.done) break
			text += new TextDecoder().decode(part.value)
			chunks++
		}
		return { status: response.status, text, chunks }
	})
	expect(stream.status).toBe(200)
	expect(
		stream.text
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as unknown),
	).toEqual([{ type: "text", text: "Local fixture reply", eventIndex: 0 }, { type: "stream_end" }])
	expect(stream.chunks).toBeGreaterThan(0)
	// The profile guard must survive the paired-phone proxy without becoming authority.
	expect(
		(
			await context.request.get(`${origin}/api/settings`, { headers: { "X-Clara-Expected-User": "user-2" } })
		).status(),
	).toBe(200)
	expect(
		(await context.request.get(`${origin}/api/settings`, { headers: { "X-Clara-Expected-User": "user-1" } })).status(),
	).toBe(409)
	await page.goto(`${origin}/app/settings`, { waitUntil: "domcontentloaded" })
	await page.getByRole("tab", { name: "Automation", exact: true }).click()
	await page.waitForURL("**/settings/automation")
	await page.getByRole("button", { name: /new rule|add rule|create rule/i }).waitFor()
	const cookie = await context.cookies()
	expect(cookie.find((c) => c.name === "__Host-clara_device")).toMatchObject({
		httpOnly: true,
		secure: true,
		sameSite: "Strict",
	})
})
it("protects the website, rejects handoff replay, and invalidates browser access after logout", async () => {
	const unauth = await browser.newContext({ ignoreHTTPSErrors: true })
	contexts.push(unauth)
	expect((await unauth.request.get(`${origin}/app/chat`)).status()).toBe(401)
	const { context, handoff } = await paired("user-1")
	expect(
		(await context.request.post(`${origin}/api/mobile/session`, { form: { handoff }, maxRedirects: 0 })).status(),
	).toBe(401)
	const { WebSocket } = await import("ws")
	const cookies = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ")
	const socket = await new Promise<import("ws").WebSocket>((resolve, reject) => {
		const ws = new WebSocket(origin.replace("https:", "wss:") + "/api/live/ws", {
			rejectUnauthorized: false,
			headers: { Cookie: cookies, Origin: origin },
		})
		ws.once("open", () => resolve(ws))
		ws.once("error", reject)
	})
	const closed = once(socket, "close")
	expect((await context.request.post(`${origin}/api/auth/logout`, { headers: { Origin: origin } })).status()).toBe(
		200,
	)
	await closed
	expect((await context.request.get(`${origin}/app/chat`)).status()).toBe(401)
})
it.skipIf(Boolean(fixtureDirectory))(
	"expires existing cookies and renews a device proof with a consistent Go/Node clock",
	async () => {
		const { context, keys } = await paired("user-1")
		expect((await context.request.get(`${origin}/api/auth/status`)).status()).toBe(200)
		await context.request.get(`${origin}/__fixture/advance`)
		expect((await context.request.get(`${origin}/api/auth/status`)).status()).toBe(401)
		const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64")
		const challenge = await context.request.post(`${origin}/api/mobile/challenge`, { data: { publicKey } })
		expect(challenge.status()).toBe(200)
		const proof = (await challenge.json()) as { id: string; message: string }
		const authentication = await context.request.post(`${origin}/api/mobile/authenticate`, {
			data: {
				id: proof.id,
				signature: sign("sha256", Buffer.from(proof.message), keys.privateKey).toString("base64"),
			},
		})
		expect(authentication.status()).toBe(200)
		const { handoff } = (await authentication.json()) as { handoff: string }
		// Authorization of the expired cookie during renewal must not prune a newly
		// issued handoff. The proxy and public host share the controlled epoch.
		expect((await context.request.get(`${origin}/api/auth/status`)).status()).toBe(401)
		const session = await context.request.post(`${origin}/api/mobile/session`, {
			form: { handoff },
			maxRedirects: 0,
		})
		expect(session.status()).toBe(303)
		expect(await (await context.request.get(`${origin}/api/auth/status`)).json()).toMatchObject({
			authenticated: true,
			activeUserId: "user-1",
		})
	},
)
it.runIf(Boolean(fixtureDirectory))(
	"holds only the explicitly requested disposable Android fixture",
	async () => {
		writeFileSync(join(fixtureDirectory!, "ready.json"), JSON.stringify({ origin, pid: process.pid }))
		await new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (existsSync(join(fixtureDirectory!, "stop"))) {
					clearInterval(timer)
					resolve()
				}
			}, 250)
		})
	},
	30 * 60 * 1000,
)
