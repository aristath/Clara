import { imageRenderArgs } from "./native-image-test-support"
import { WebSocket } from "ws"
import { LIVE_PROTOCOL } from "@clara/shared"
import { beforeAll, afterAll, expect, it, vi } from "vitest"
import { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR, SHARED_DIR } from "$lib/server/core/paths"
import { startClaraServer, type ClaraServerHandle } from "./runtime"
import { startTestGoHost } from "./test-go-host"
import { fixtureServiceToken, verifyAuthProfileScenario, type ProfileRequest } from "./test-auth-profile"
import baseline from "./testdata/auth-profile-baseline.json"
import { enqueueToolJob, waitForToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession } from "$lib/server/chat/file-test-support"
const physical = vi.hoisted(() => ({ image: vi.fn() }))
vi.mock("$lib/server/integrations/process-runtime", async (original) => {
	const actual = await original<typeof import("$lib/server/integrations/process-runtime")>()
	const { controlledImageProcess } = await import("./native-image-test-support")
	return { ...actual, runNativeProcess: controlledImageProcess(physical.image, actual.runNativeProcess) }
})
vi.mock("$lib/server/display/client", async (original) => ({
	...(await original<typeof import("$lib/server/display/client")>()),
	sendDisplayRequest: vi.fn(() => Promise.resolve({ ok: true })),
}))

vi.unmock("$lib/server/core/go-engine")
let core: ClaraServerHandle
let front: Awaited<ReturnType<typeof startTestGoHost>>
beforeAll(async () => {
	expect(CLARA_DIR).toContain("clara-unit-home-")
	mkdirSync(SHARED_DIR, { recursive: true })
	writeFileSync(
		join(SHARED_DIR, "users.json"),
		JSON.stringify({
			users: [
				{ id: "user-1", label: "John" },
				{ id: "user-2", label: "Mary" },
			],
		}),
	)
	writeFileSync(join(SHARED_DIR, "service-auth.json"), JSON.stringify({ token: fixtureServiceToken }))
	core = await startClaraServer({ backgroundServices: false, log: false })
	front = await startTestGoHost(CLARA_DIR)
	expect(
		front.remoteUrl,
		"fixture needs a local non-loopback address to exercise real remote peer provenance",
	).not.toBeNull()
})
afterAll(async () => {
	await front?.close()
	await core?.close()
})

const request: ProfileRequest = (path, headers = {}, body, peer = "192.0.2.10") => {
	const local = peer.startsWith("127.") || peer === "::1"
	return fetch((local ? front.url : front.remoteUrl!) + path, {
		method: body === undefined ? "GET" : "POST",
		headers,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
}

it.each(baseline.requests)(
	"replays predecessor HTTP admission through the real Go front door: $name",
	async (sample) => {
		const response = await request(sample.path, sample.headers as HeadersInit | undefined, sample.body, sample.peer)
		expect(response.headers.get("content-type")).toBe("application/json")
		expect({ status: response.status, body: (await response.json()) as unknown }).toEqual(sample.expected)
		expect(response.headers.getSetCookie()).toEqual([])
	},
)

it("preserves the complete predecessor cookie/service/profile scenario through Go", () =>
	verifyAuthProfileScenario(request))

it("keeps the real execution owner and resource lease alive across a Go crash and restart", async () => {
	const store = getToolJobStore()
	fixtureSession(chatStore(), "execution-fixture")
	const source = chatStore().appendMessage("execution-fixture", "assistant", "Accepted fixture work")!
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	const execute = physical.image.mockImplementation(async () => {
		await held
		return { ok: true, text: "accepted fixture output" }
	})
	const makeJob = (callId: string) =>
		enqueueToolJob({
			name: "image_render",
			args: imageRenderArgs(),
			callId,
			owner: {
				userId: "user-1",
				sessionId: "execution-fixture",
				runId: "run",
				messageId: source.id,
				workspace: "/tmp",
			},
			resources: ["test:m1-device"],
			dependencies: [],
		})
	try {
		const accepted = await makeJob("accepted")
		await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce(), { timeout: 5000 })
		const waiting = await makeJob("waiting-for-same-resource")
		expect(store.get(waiting.id)?.status).toBe("queued")
		const owner = process.pid,
			oldFront = front.pid,
			originalURL = front.url
		await front.restart("SIGKILL")
		expect(front.pid).not.toBe(oldFront)
		expect(front.url).toBe(originalURL)
		expect(process.pid).toBe(owner)
		expect(store.get(accepted.id)?.status).toBe("running")
		expect(store.get(waiting.id)?.status).toBe("queued")
		expect(execute).toHaveBeenCalledOnce()
		const response = await request("/api/sessions", { "x-clara-service-token": fixtureServiceToken })
		expect(response.status).toBe(200)
		await response.json()
		release()
		expect((await waitForToolJob(accepted.id, undefined, 5000)).data?.asset_id).toBe(accepted.id)
		expect((await waitForToolJob(waiting.id, undefined, 5000)).ok).toBe(true)
		expect(execute).toHaveBeenCalledTimes(2)
	} finally {
		release()
		await stopToolJobs()
	}
}, 15000)

it("does not authenticate any WebSocket with a service or proxy token alone", async () => {
	for (const path of ["/api/live/ws", "/api/terminal/ws", "/api/desktop/ws"]) {
		const status = await new Promise<number>((resolve, reject) => {
			const socket = new WebSocket(front.url.replace("http:", "ws:") + path, LIVE_PROTOCOL, {
				origin: front.url,
				headers: {
					"x-clara-service-token": fixtureServiceToken,
					"x-clara-proxy-token": fixtureServiceToken,
					"x-clara-proxy-local": "1",
				},
			})
			socket.once("unexpected-response", (_, response) => {
				response.resume()
				socket.terminate()
				resolve(response.statusCode ?? 0)
			})
			socket.once("open", () => {
				socket.terminate()
				reject(new Error("Service-only socket acquired a browser identity"))
			})
			socket.on("error", () => undefined)
		})
		expect(status).toBe(401)
	}
})

it("retains the native 64KiB message limit across fragmented WebSocket frames", async () => {
	const login = await request("/api/auth/login", {}, { userId: "user-1", pin: "0000" })
	const cookie = login.headers
		.getSetCookie()
		.map((header) => header.split(";")[0])
		.join("; ")
	const code = await new Promise<number>((resolve, reject) => {
		const socket = new WebSocket(front.url.replace("http:", "ws:") + "/api/live/ws", LIVE_PROTOCOL, {
			origin: front.url,
			headers: { cookie },
		})
		socket.once("message", () => {
			socket.send(Buffer.alloc(32 * 1024), { binary: true, fin: false })
			socket.send(Buffer.alloc(33 * 1024), { binary: true, fin: true })
		})
		socket.once("unexpected-response", (_, response) => {
			response.resume()
			socket.terminate()
			reject(new Error(`Browser socket rejected: ${response.statusCode}`))
		})
		socket.once("close", resolve)
		socket.on("error", () => undefined)
	})
	expect(code).toBe(1009)
})

it("restores opaque auth guards across a Go-only crash without bootstrapping missing records", async () => {
	const login = await request("/api/auth/login", {}, { userId: "user-1", pin: "0000" })
	expect(login.status).toBe(200)
	const cookie = login.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ")
	const names = ["users.json", "auth.json", "paired-devices.json", "security.initialized"].filter((name) =>
		existsSync(join(SHARED_DIR, name)),
	)
	const originals = new Map(names.map((name) => [name, readFileSync(join(SHARED_DIR, name))]))
	for (const name of names) renameSync(join(SHARED_DIR, name), join(SHARED_DIR, name + ".fixture-removed"))
	try {
		await front.restart("SIGKILL")
		expect((await request("/api/auth/status", { cookie })).status).toBe(500)
		expect((await request("/api/auth/login", {}, { userId: "user-1", pin: "0000" })).status).toBe(400)
		for (const name of names)
			expect(existsSync(join(SHARED_DIR, name)), `missing ${name} was recreated`).toBe(false)
	} finally {
		for (const name of names) renameSync(join(SHARED_DIR, name + ".fixture-removed"), join(SHARED_DIR, name))
	}
	expect((await request("/api/auth/status", { cookie })).status).toBe(200)
	for (const name of names) expect(readFileSync(join(SHARED_DIR, name))).toEqual(originals.get(name))
})

it("keeps signed browser access and private IPC working when the supplied service credential disappears", async () => {
	const login = await request("/api/auth/login", {}, { userId: "user-1", pin: "0000" })
	expect(login.status).toBe(200)
	const cookie = login.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ")
	const path = join(SHARED_DIR, "service-auth.json")
	renameSync(path, path + ".fixture-removed")
	try {
		expect((await request("/api/auth/status", { cookie })).status).toBe(200)
		expect((await request("/api/sessions", { cookie })).status).toBe(200)
		expect((await request("/api/sessions", { "x-clara-service-token": fixtureServiceToken })).status).toBe(401)
		await front.restart("SIGKILL")
		expect((await request("/api/sessions", { cookie })).status).toBe(200)
	} finally {
		renameSync(path + ".fixture-removed", path)
	}
})
