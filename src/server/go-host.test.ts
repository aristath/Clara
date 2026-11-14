import { WebSocket } from "ws"
import { LIVE_PROTOCOL } from "../../apps/clara-ui/src/browser/index.js"
import { beforeAll, afterAll, expect, it } from "vitest"
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
	readFileSync,
	existsSync,
	renameSync,
	realpathSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startTestGoHost } from "./test-go-host"
import { fixtureServiceToken, type ProfileRequest } from "./test-auth-profile"

const home = mkdtempSync(join(tmpdir(), "clara-native-auth-"))
const CLARA_DIR = join(home, ".clara"),
	SHARED_DIR = join(CLARA_DIR, "shared")
let front: Awaited<ReturnType<typeof startTestGoHost>>
beforeAll(async () => {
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
	front = await startTestGoHost(CLARA_DIR)
	expect(
		front.remoteUrl,
		"fixture needs a local non-loopback address to exercise real remote peer provenance",
	).not.toBeNull()
})
afterAll(async () => {
	await front?.close()
	rmSync(home, { recursive: true, force: true })
})

const request: ProfileRequest = (path, headers = {}, body, peer = "192.0.2.10") => {
	const local = peer.startsWith("127.") || peer === "::1"
	return fetch((local ? front.url : front.remoteUrl!) + path, {
		method: body === undefined ? "GET" : "POST",
		// Each assertion uses a fresh connection across deliberate process kills.
		headers: { connection: "close", ...headers },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
}

it("uses the production Go entries for both application roles with a disposable home and no Node tools", () => {
	for (const pid of [front.pid, front.executionPid]) {
		expect(pid).toBeGreaterThan(0)
		expect(realpathSync(`/proc/${pid}/exe`)).toBe(realpathSync(".bin/core"))
		const environment = new Map(
			readFileSync(`/proc/${pid}/environ`, "utf8")
				.split("\0")
				.map((value) => {
					const separator = value.indexOf("=")
					return [value.slice(0, separator), value.slice(separator + 1)]
				}),
		)
		expect(environment.get("HOME")).toBe(home)
		const path = environment.get("PATH")!
		for (const command of ["node", "npm", "npx"]) expect(existsSync(join(path, command))).toBe(false)
		expect(existsSync(join(realpathSync(`/proc/${pid}/cwd`), "node_modules"))).toBe(false)
	}
})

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
