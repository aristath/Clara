import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { sdkServer } from "./test-sdk"

const transport = vi.hoisted(() => ({
	mode: "",
	workers: new Map<string, number>(),
	plans: [] as string[],
	publications: 0,
	saved: "",
	compileHeld: false,
	releaseCompile: undefined as (() => void) | undefined,
}))
vi.mock("../core/go-engine.ts", async (original) => {
	const actual = await original<typeof import("../core/go-engine.ts")>()
	return {
		...actual,
		createGoQuery: (...args: Parameters<typeof actual.createGoQuery>) => {
			const query = actual.createGoQuery(...args),
				send = query.async.bind(query)
			return Object.assign(query, {
				async: async <T>(request: Record<string, unknown>): Promise<T> => {
					const reply = await send<T>(request)
					if (request.op === "compile" && transport.mode === "hold-compile") {
						transport.mode = ""
						transport.compileHeld = true
						await new Promise<void>((resolve) => {
							transport.releaseCompile = resolve
						})
					}
					if (typeof request.address === "string")
						transport.workers.set(request.address, (reply as { worker: number }).worker)
					if (request.op === "play") transport.plans.push(JSON.stringify(request.plan))
					if (request.op === "publish") transport.publications++
					if (request.op === "publish" && transport.mode === "observed-then-lost") {
						transport.mode = ""
						const path = join(directory, "loop.json")
						transport.saved = readFileSync(path, "utf8")
						await engine.list()
						rmSync(path)
						throw new actual.GoTransportError("Lost publication after a concurrent read")
					}
					if (transport.mode === request.op) {
						transport.mode = ""
						throw new actual.GoTransportError("Lost lighting reply")
					}
					return reply
				},
			})
		},
	}
})
import { LightingEngine } from "./engine"
let sdk: Awaited<ReturnType<typeof sdkServer>>, engine: LightingEngine, directory: string
const program = {
	name: "loop",
	description: "Test",
	repeat: 0,
	steps: [
		{ colors: ["ff0000"], hold_ms: 200 },
		{ colors: ["0000ff"], fade_ms: 200, hold_ms: 200 },
	],
}
beforeEach(async () => {
	sdk = await sdkServer()
	directory = mkdtempSync(join(tmpdir(), "clara-lighting-engine-"))
	engine = new LightingEngine({ directory, address: sdk.address })
	transport.mode = ""
	transport.plans = []
	transport.publications = 0
	transport.compileHeld = false
	transport.releaseCompile = undefined
})
afterEach(async () => {
	sdk.state.hold = false
	await engine.shutdown()
	await sdk.close()
	rmSync(directory, { recursive: true, force: true })
})
it("uses real fragmented OpenRGB packets, selects only the fan zone and preserves the other fan", async () => {
	await engine.set({ color: "00ff00", target: "top" })
	await expect.poll(async () => (await engine.status()).playing).toBe(false)
	expect(sdk.colors()).toEqual([...Array<string>(12).fill("00ff00"), ...Array<string>(12).fill("000080")])
	const count = sdk.writes.length
	expect((await engine.status()).connected).toBe(true)
	expect(sdk.writes).toHaveLength(count)
	expect(sdk.packets.filter((p) => [1000, 1100, 1051].includes(p.id)).every((p) => p.device === 1)).toBe(true)
	expect(sdk.packets.find((p) => p.id === 1051)?.body.readUInt32LE(4)).toBe(1)
})

it("configures an empty fan header before writing only its selected zone", async () => {
	await engine.shutdown()
	await sdk.close()
	sdk = await sdkServer([])
	engine = new LightingEngine({ directory, address: sdk.address })
	await engine.set({ colors: ["ff0000", "0000ff"] })
	expect(sdk.colors()).toEqual([...Array<string>(12).fill("ff0000"), ...Array<string>(12).fill("0000ff")])
	expect(
		sdk.packets.filter((packet) => [1000, 1100, 1051].includes(packet.id)).every((packet) => packet.device === 1),
	).toBe(true)
	expect(sdk.packets.find((packet) => packet.id === 1000)?.body.readUInt32LE(0)).toBe(1)
})
it("accepts a transition then finishes its exact final frame independently", async () => {
	expect((await engine.set({ color: "ffffff", transition_ms: 200 })).playing).toBe(true)
	await expect.poll(async () => (await engine.status()).playing).toBe(false)
	expect(sdk.writes.length).toBeGreaterThan(2)
	expect(sdk.colors()).toEqual(Array<string>(24).fill("ffffff"))
})
it("invalid input preserves accepted playback and replacement leaves no stale frames", async () => {
	await engine.playNamed({ steps: program.steps, repeat: 0 })
	await expect(engine.set({ color: "bad" })).rejects.toThrow("Colors")
	expect((await engine.status()).playing).toBe(true)
	await engine.set({ color: "123456" })
	await expect.poll(async () => (await engine.status()).playing).toBe(false)
	const count = sdk.writes.length
	await new Promise((resolve) => setTimeout(resolve, 150))
	expect(sdk.writes).toHaveLength(count)
	expect(sdk.colors()).toEqual(Array<string>(24).fill("123456"))
})
it("preserves command invocation order when an earlier compilation reply is delayed", async () => {
	transport.mode = "hold-compile"
	const first = engine.set({ color: "112233" })
	await expect.poll(() => transport.compileHeld).toBe(true)
	const second = engine.set({ color: "aabbcc" })
	// Let a concurrent native compilation finish before releasing the first.
	await new Promise((resolve) => setTimeout(resolve, 80))
	transport.releaseCompile!()
	await Promise.all([first, second])
	expect(sdk.colors()).toEqual(Array<string>(24).fill("aabbcc"))
})
it("stop holds the last frame and shutdown refuses later writes", async () => {
	await engine.playNamed({ steps: program.steps, repeat: 0 })
	await engine.stop()
	const held = sdk.colors(),
		count = sdk.writes.length
	await new Promise((resolve) => setTimeout(resolve, 100))
	expect(sdk.writes).toHaveLength(count)
	expect(sdk.colors()).toEqual(held)
	await engine.shutdown()
	await expect(engine.set({ color: "ffffff" })).rejects.toThrow("shutting down")
})
it("cancels blocked SDK startup while library requests remain usable", async () => {
	sdk.state.hold = true
	const signal = new AbortController()
	const pending = engine.set({ color: "ffffff" }, signal.signal)
	const rejected = expect(pending).rejects.toThrow()
	await expect.poll(() => sdk.packets.length).toBeGreaterThan(0)
	expect((await engine.list()).animations).toHaveLength(5)
	signal.abort()
	await rejected
	expect(sdk.writes).toHaveLength(0)
	sdk.state.hold = false
	expect((await engine.status()).last_error).toBe(null)
	await engine.set({ color: "abcdef" })
	expect(sdk.colors()).toEqual(Array<string>(24).fill("abcdef"))
})

it("keeps read-only control status outside the mutation queue", async () => {
	sdk.state.hold = true
	const controller = new AbortController()
	const pending = engine.control({ action: "status" }, controller.signal)
	const rejected = expect(pending).rejects.toThrow()
	await expect.poll(() => sdk.packets.length).toBeGreaterThan(0)
	sdk.state.hold = false
	try {
		await engine.set({ color: "abcdef" })
		expect(sdk.colors()).toEqual(Array<string>(24).fill("abcdef"))
	} finally {
		controller.abort()
		await rejected
	}
})

it("reports malformed SDK packets while keeping the animation library available", async () => {
	sdk.state.badPacket = true
	await expect(engine.set({ color: "ffffff" })).rejects.toThrow("Invalid OpenRGB packet")
	expect((await engine.get("aurora")).name).toBe("aurora")
	sdk.state.badPacket = false
	await engine.set({ color: "123456" })
})

it("detaches initiating cancellation after playback acceptance", async () => {
	const controller = new AbortController()
	await engine.playNamed({ steps: program.steps, repeat: 0 }, controller.signal)
	controller.abort()
	expect((await engine.status()).playing).toBe(true)
	await engine.stop()
})
it("rejects startup readback mismatch and reports later SDK failures", async () => {
	sdk.state.rejectReadback = true
	await expect(engine.set({ color: "ffffff" })).rejects.toThrow("readback")
	expect((await engine.status()).last_error).toContain("readback")
	sdk.state.rejectReadback = false
	await engine.playNamed({ steps: program.steps, repeat: 0 })
	sdk.state.failWrite = true
	await expect.poll(async () => (await engine.status()).playing).toBe(false)
	expect((await engine.status()).last_error).toBeTruthy()
	sdk.state.failWrite = false
	await engine.set({ color: "112233" })
	expect(sdk.colors()).toEqual(Array<string>(24).fill("112233"))
})
it("replays a lost acceptance reply without restarting the animation", async () => {
	transport.mode = "play"
	const state = await engine.playNamed({ steps: program.steps, repeat: 0 })
	expect(state.playing).toBe(true)
	expect(transport.plans).toHaveLength(2)
	expect(transport.plans[0]).toBe(transport.plans[1])
	expect(sdk.state.connections).toBe(1)
})

it("retains the same prepared hardware snapshot after a lost preparation reply", async () => {
	transport.mode = "prepare"
	await engine.playNamed({ steps: program.steps, repeat: 0 })
	expect(sdk.state.connections).toBe(1)
	expect(sdk.packets.filter((packet) => packet.id === 1100)).toHaveLength(1)
})

it("serializes physical writers across overlapping native workers", async () => {
	await engine.playNamed({ steps: program.steps, repeat: 0 })
	const other = new LightingEngine({ directory, address: sdk.address })
	const waiting = other.set({ color: "fedcba" })
	try {
		expect((await other.list()).animations).toHaveLength(5)
		await engine.shutdown()
		await waiting
		expect(sdk.colors()).toEqual(Array<string>(24).fill("fedcba"))
		const count = sdk.writes.length
		await new Promise((resolve) => setTimeout(resolve, 100))
		expect(sdk.writes).toHaveLength(count)
	} finally {
		await other.shutdown()
	}
})

it("shuts down a blocked startup without reviving its command", async () => {
	sdk.state.hold = true
	const pending = engine.set({ color: "ffffff" })
	const rejected = expect(pending).rejects.toThrow()
	await expect.poll(() => sdk.packets.length).toBeGreaterThan(0)
	await engine.shutdown()
	await rejected
	expect(sdk.writes).toHaveLength(0)
})

it("stop cancels a command still awaiting validation rather than letting it revive later", async () => {
	const pending = engine.set({ color: "ffffff" })
	const rejected = expect(pending).rejects.toThrow()
	await engine.stop()
	await rejected
	expect(sdk.writes).toHaveLength(0)
	expect((await engine.status()).playing).toBe(false)
})
it("a validated control stop does not cancel a command invoked after it", async () => {
	const stopped = engine.control({ action: "stop" })
	const next = engine.set({ color: "abcdef" })
	await stopped
	await next
	expect(sdk.colors()).toEqual(Array<string>(24).fill("abcdef"))
})

it("does not resume an older animation over a replacement after worker loss", async () => {
	await engine.playNamed({ steps: program.steps, repeat: 0 })
	process.kill(transport.workers.get(sdk.address)!, "SIGKILL")
	await engine.set({ color: "314159" })
	const count = sdk.writes.length
	await new Promise((resolve) => setTimeout(resolve, 400))
	expect(sdk.writes).toHaveLength(count)
	expect(sdk.colors()).toEqual(Array<string>(24).fill("314159"))
})
it.each(["SIGKILL", "SIGTERM"] as const)(
	"recovers a %s native worker with the same accepted timeline",
	async (signal) => {
		const first = await engine.playNamed({ steps: program.steps, repeat: 0 })
		const started = (first.animation as { started_at: number }).started_at
		const pid = transport.workers.get(sdk.address)
		expect(pid).toBeGreaterThan(0)
		process.kill(pid!, signal)
		await expect.poll(() => sdk.state.connections, { timeout: 5000 }).toBeGreaterThan(1)
		const restored = await engine.status()
		expect(restored.playing).toBe(true)
		expect((restored.animation as { started_at: number }).started_at).toBe(started)
		await engine.stop()
		const count = sdk.writes.length
		await new Promise((resolve) => setTimeout(resolve, 100))
		expect(sdk.writes).toHaveLength(count)
	},
)
it("saves exact normalized bytes, recovers lost publication and isolates damaged overrides", async () => {
	transport.mode = "publish"
	const saved = await engine.save(program)
	expect(transport.publications).toBe(2)
	expect(JSON.parse(readFileSync(join(directory, "loop.json"), "utf8"))).toEqual(saved)
	writeFileSync(join(directory, "heartbeat.json"), "damaged")
	const listed = await engine.list()
	expect(listed.diagnostics).toHaveLength(1)
	expect(listed.animations.some((a) => a.name === "heartbeat")).toBe(false)
	await expect(engine.get("heartbeat")).rejects.toThrow("repair")
	expect((await engine.get("aurora")).source).toBe("builtin")
	expect(readFileSync(join(directory, "heartbeat.json"), "utf8")).toBe("damaged")
})
it("preserves an observed library identity across replacement and restoration", async () => {
	await engine.list()
	renameSync(directory, directory + "-retained")
	mkdirSync(directory)
	await expect(engine.list()).rejects.toThrow("directory changed")
	rmSync(directory, { recursive: true })
	renameSync(directory + "-retained", directory)
	expect((await engine.list()).animations).toHaveLength(5)
})

it("does not recreate a newly saved file after another read observed it disappear", async () => {
	transport.mode = "observed-then-lost"
	const pending = engine.save(program)
	const path = join(directory, "loop.json")
	try {
		await expect.poll(() => transport.publications).toBeGreaterThanOrEqual(2)
		expect(existsSync(path)).toBe(false)
	} finally {
		writeFileSync(path, transport.saved)
		await pending
	}
	expect((await engine.get("loop")).name).toBe("loop")
})
