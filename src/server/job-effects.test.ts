import { createServer, request as httpRequest } from "node:http"
import { once } from "node:events"
import { afterEach, expect, it, vi } from "vitest"
import { JobProviderCalls } from "./job-effects"
import { ownerEffect } from "./owner-effects"
import { decodeGoValues } from "$lib/server/core/go-values"
import { JobStorageError } from "$lib/server/tools/jobs/records"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import type { ToolJob } from "$lib/server/tools/jobs/model"

const render = vi.hoisted(() => ({ image: vi.fn() }))
vi.mock("$lib/server/integrations/process-runtime", () => ({ runNativeProcess: render.image }))
afterEach(() => vi.resetAllMocks())

function input() {
	return {
		operation: "tool-effect" as const,
		effect: { kind: "playbook-process", request: { command: "controlled", args: [], cwd: "/workspace" } },
		job: {
			id: "job",
			callId: "call",
			name: "image_render",
			args: { prompt: "test image" },
			owner: { userId: "user-1", runId: "run", workspace: "/workspace" },
			resources: ["gpu"],
			dependencies: [],
			status: "running",
			result: null,
			external: [],
			createdAt: 1,
			updatedAt: 1,
			deliveredAt: null,
		} satisfies ToolJob,
	}
}

it("retains JavaScript callbacks and backpressures console pages until Core retains their consumed offset", async () => {
	let published = 0
	const raw = '{"id":"call:0","arguments":{"value":"\\ud800"}}'
	const callbacks = ['{"id":"call:0","method":"finish","recoverable":false}']
	const events = Array.from({ length: 260 }, (_, index) => ({ type: "output", data: `line ${index}` }))
	const calls = new JobProviderCalls(async (_input, _signal, _retain, publish, control) => {
		control((command) => {
			if (command.type === "observe") return [...callbacks]
			if (command.type === "prepare") return raw
			if (command.type === "return") callbacks.length = 0
			return null
		})
		for (const event of events) {
			await publish(event)
			published++
		}
		return "original VM result"
	})
	const invocation = { ...input(), operation: "tool-effect" as const, effect: { kind: "playbook-javascript" } }
	const start = { command: "start", id: "root-vm", input: invocation, after: 0, consumed: 0 }
	await calls.request("user-1", start)
	await vi.waitFor(() => expect(published).toBe(128))
	const first = await calls.request("user-1", { command: "status", id: start.id, after: 0 })
	expect(first).toMatchObject({ pending: callbacks, progress: { events: events.slice(0, 128), after: 128 } })
	expect(await calls.request("user-1", { command: "status", id: start.id, after: 0 })).toEqual(first)
	expect(published).toBe(128)
	expect(
		await calls.request("other", { command: "control", id: start.id, control: { type: "prepare", id: "call:0" } }),
	).toEqual({ status: "missing" })
	expect(
		await calls.request("user-1", { command: "control", id: start.id, control: { type: "prepare", id: "call:0" } }),
	).toMatchObject({ controlValue: raw })
	await calls.request("user-1", { command: "status", id: start.id, after: 128, consumed: 128 })
	await vi.waitFor(() => expect(published).toBe(256))
	expect(await calls.request("user-1", { command: "status", id: start.id, after: 128 })).toMatchObject({
		progress: { events: events.slice(128, 256) },
	})
	await calls.request("user-1", { command: "control", id: start.id, control: { type: "return", id: "call:0" } })
	await calls.request("user-1", { command: "status", id: start.id, after: 256, consumed: 256 })
	await vi.waitFor(() => expect(published).toBe(260))
	const completed = await calls.request("user-1", { command: "status", id: start.id, after: 256 })
	expect(completed).toMatchObject({
		status: "done",
		value: "original VM result",
		pending: [],
		progress: { events: events.slice(256) },
	})
	expect(await calls.request("user-1", { command: "ack", id: start.id, receipt: completed.receipt })).toEqual({
		status: "missing",
	})
})

it("keeps raw physical response pages through observer replacement until the original receipt is acknowledged", async () => {
	let publish!: (event: unknown) => void,
		finish!: (value: unknown) => void,
		dispatched = 0
	const calls = new JobProviderCalls((_input, _signal, _retain, observe) => {
		dispatched++
		publish = (event) => {
			void observe(event)
		}
		return new Promise((resolve) => {
			finish = resolve
		})
	})
	const start = { command: "start", id: "streaming-request", input: input(), after: 0 }
	await calls.request("user-1", start)
	await Promise.resolve()
	const events = Array.from({ length: 260 }, (_, index) => ({ type: "chunk", text: `original ${index} α🐾` }))
	for (const event of events) publish(event)
	const page = (after: number) => calls.request("user-1", { command: "status", id: start.id, after })
	const first = await page(0)
	expect(first).toMatchObject({
		status: "running",
		progress: { events: events.slice(0, 128), after: 128, more: true },
	})
	expect(await page(128)).toMatchObject({ progress: { events: events.slice(128, 256), after: 256, more: true } })
	expect(await page(256)).toMatchObject({ progress: { events: events.slice(256), after: 260, more: false } })
	first.progress!.events.length = 0
	expect(await page(0)).toMatchObject({ progress: { events: events.slice(0, 128) } })
	expect(await calls.request("clara", { command: "status", id: start.id, after: 0 })).toEqual({ status: "missing" })
	finish("original completion")
	await vi.waitFor(async () => expect((await page(260)).status).toBe("done"))
	const completed = await calls.request("user-1", start)
	expect(completed).toMatchObject({
		status: "done",
		value: "original completion",
		progress: { events: events.slice(0, 128) },
	})
	expect(dispatched).toBe(1)
	expect(await calls.request("user-1", { command: "ack", id: start.id, receipt: completed.receipt })).toEqual({
		status: "missing",
	})
	expect(await page(0)).toEqual({ status: "missing" })
})

it("registers before execution and returns the same accepted result after a lost reply", async () => {
	let finish!: (value: unknown) => void
	const execute = vi.fn(
		() =>
			new Promise((resolve) => {
				finish = resolve
			}),
	)
	const calls = new JobProviderCalls(execute)
	const args = { command: "start", id: "stable", input: input() }
	expect(await calls.request("user-1", args)).toEqual({ status: "running" })
	expect(await calls.request("user-1", args)).toEqual({ status: "running" })
	await Promise.resolve()
	expect(execute).toHaveBeenCalledTimes(1)
	finish({ ok: true, text: "Already rendered", data: { assetId: "asset" } })
	await vi.waitFor(async () =>
		expect((await calls.request("user-1", { command: "status", id: "stable" })).status).toBe("done"),
	)
	const accepted = await calls.request("user-1", args)
	expect(accepted.value).toEqual({ ok: true, text: "Already rendered", data: { assetId: "asset" } })
	expect(await calls.request("user-1", args)).toEqual(accepted)
	expect(execute).toHaveBeenCalledTimes(1)
	;(accepted.value as { text: string }).text = "Caller mutation"
	expect(((await calls.request("user-1", args)).value as { text: string }).text).toBe("Already rendered")
})

it("does not forget a running call or its result without the matching acknowledgement", async () => {
	let finish!: (value: unknown) => void
	const calls = new JobProviderCalls(
		() =>
			new Promise((resolve) => {
				finish = resolve
			}),
	)
	await calls.request("user-1", { command: "start", id: "retained", input: input() })
	expect(await calls.request("user-1", { command: "ack", id: "retained" })).toEqual({ status: "running" })
	await Promise.resolve()
	finish("Accepted output")
	await vi.waitFor(async () =>
		expect((await calls.request("user-1", { command: "status", id: "retained" })).status).toBe("done"),
	)
	const completed = await calls.request("user-1", { command: "status", id: "retained" })
	expect(await calls.request("user-1", { command: "ack", id: "retained", receipt: "other" })).toEqual(completed)
	expect(await calls.request("user-1", { command: "ack", id: "retained", receipt: completed.receipt })).toEqual({
		status: "missing",
	})
	expect(await calls.request("user-1", { command: "ack", id: "retained", receipt: completed.receipt })).toEqual({
		status: "missing",
	})
})

it("keeps profile isolation and rejects reuse of an invocation for different inputs", async () => {
	const execute = vi.fn((_input: { job: ToolJob }, _signal: AbortSignal) => Promise.resolve("Output"))
	const calls = new JobProviderCalls(execute)
	const original = input()
	await calls.request("user-1", { command: "start", id: "bound", input: original })
	expect(await calls.request("clara", { command: "status", id: "bound" })).toEqual({ status: "missing" })
	expect(await calls.request("clara", { command: "cancel", id: "bound" })).toEqual({ status: "missing" })
	await expect(calls.request("clara", { command: "start", id: "bound", input: original })).rejects.toThrow("owner")
	const different = input()
	different.job.args.prompt = "Another image"
	await expect(calls.request("user-1", { command: "start", id: "bound", input: different })).rejects.toThrow(
		"another action",
	)
	original.job.args.prompt = "Changed after admission"
	await Promise.resolve()
	expect(execute).toHaveBeenCalledTimes(1)
	expect(execute.mock.calls[0][0].job.args.prompt).toBe("test image")
})

it("cancellation retains an uninterruptible provider's actual result", async () => {
	let finish!: (value: unknown) => void
	let signal!: AbortSignal
	const calls = new JobProviderCalls((_input, physicalSignal) => {
		signal = physicalSignal
		return new Promise((resolve) => {
			finish = resolve
		})
	})
	await calls.request("user-1", { command: "start", id: "cancel", input: input() })
	await Promise.resolve()
	expect(await calls.request("user-1", { command: "cancel", id: "cancel" })).toEqual({ status: "running" })
	expect(signal.aborted).toBe(true)
	finish({ ok: true, text: "Action completed despite cancellation" })
	await vi.waitFor(async () =>
		expect((await calls.request("user-1", { command: "status", id: "cancel" })).status).toBe("done"),
	)
	expect((await calls.request("user-1", { command: "status", id: "cancel" })).value).toEqual({
		ok: true,
		text: "Action completed despite cancellation",
	})
})

it.each([false, true])("preserves the physical shutdown reason, cancelled at admission=%s", async (atAdmission) => {
	let signal!: AbortSignal
	let finish!: () => void
	const execute = vi.fn((_input, physicalSignal: AbortSignal) => {
		signal = physicalSignal
		return new Promise((resolve) => {
			finish = () => resolve("Saved before shutdown")
		})
	})
	const calls = new JobProviderCalls(execute)
	await calls.request("user-1", {
		command: "start",
		id: "shutdown",
		input: input(),
		cancelled: atAdmission,
		shutdown: true,
	})
	if (atAdmission) {
		await vi.waitFor(async () =>
			expect((await calls.request("user-1", { command: "status", id: "shutdown" })).status).toBe("done"),
		)
		expect(execute).not.toHaveBeenCalled()
		expect((await calls.request("user-1", { command: "status", id: "shutdown" })).failure?.message).toBe(
			new RuntimeShutdownError().message,
		)
	} else {
		await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
		await calls.request("user-1", { command: "cancel", id: "shutdown", shutdown: true })
		expect(signal.reason).toBeInstanceOf(RuntimeShutdownError)
		finish()
		await vi.waitFor(async () =>
			expect((await calls.request("user-1", { command: "status", id: "shutdown" })).status).toBe("done"),
		)
		expect((await calls.request("user-1", { command: "status", id: "shutdown" })).value).toBe("Saved before shutdown")
	}
})

it("cancellation before a registered call starts prevents its physical effect", async () => {
	const execute = vi.fn(() => Promise.resolve("Must not run"))
	const calls = new JobProviderCalls(execute)
	const started = calls.request("user-1", { command: "start", id: "not-started", input: input() })
	await calls.request("user-1", { command: "cancel", id: "not-started" })
	await started
	await vi.waitFor(async () =>
		expect((await calls.request("user-1", { command: "status", id: "not-started" })).status).toBe("done"),
	)
	expect(execute).not.toHaveBeenCalled()
	expect((await calls.request("user-1", { command: "status", id: "not-started" })).failure?.message).toBe(
		"Tool invocation cancelled",
	)
})

it("keeps the original Go-authored input available for adoption and filters it by profile", async () => {
	const calls = new JobProviderCalls((input) => {
		input.job.args.prompt = "Provider-local mutation"
		return Promise.resolve("Original output")
	})
	const accepted = input()
	await calls.request("user-1", { command: "start", id: "adopt", input: accepted })
	await vi.waitFor(async () =>
		expect((await calls.request("user-1", { command: "status", id: "adopt" })).status).toBe("done"),
	)
	expect(calls.inventory("clara")).toEqual([])
	expect(calls.inventory("user-1")).toMatchObject([
		{ id: "adopt", input: accepted, status: "done", value: "Original output" },
	])
	const snapshot = calls.inventory("user-1")
	snapshot[0].input.job.args.prompt = "Observer mutation"
	expect(calls.inventory("user-1")[0].input.job.args.prompt).toBe("test image")
	await calls.request("user-1", { command: "ack", id: "adopt", receipt: snapshot[0].receipt })
	expect(calls.inventory("user-1")).toEqual([])
})

it("retries physical handle cleanup without discarding the accepted outcome or repeating its action", async () => {
	const release = vi.fn().mockRejectedValueOnce(new Error("Lease release reply lost")).mockResolvedValue(undefined)
	const execute = vi.fn((_input, _signal, retain: (release: () => Promise<void>) => void) => {
		retain(release)
		return Promise.resolve("Accepted output")
	})
	const calls = new JobProviderCalls(execute)
	await calls.request("user-1", { command: "start", id: "lease", input: input() })
	let completed!: Awaited<ReturnType<typeof calls.request>>
	await vi.waitFor(async () => {
		completed = await calls.request("user-1", { command: "status", id: "lease" })
		expect(completed.status).toBe("done")
	})
	expect(release).not.toHaveBeenCalled()
	const ack = { command: "ack", id: "lease", receipt: completed.receipt }
	await expect(calls.request("user-1", ack)).rejects.toThrow("Lease release reply lost")
	expect(await calls.request("user-1", { command: "status", id: "lease" })).toEqual(completed)
	const replies = await Promise.all([calls.request("user-1", ack), calls.request("user-1", ack)])
	expect(replies).toEqual([{ status: "missing" }, { status: "missing" }])
	expect(release).toHaveBeenCalledTimes(2)
	expect(execute).toHaveBeenCalledOnce()
})

it.each([
	[new JobStorageError("Repair original storage"), true, false],
	[Object.assign(new Error("Accepted but reply lost"), { outcomeUnknown: true }), false, true],
	[new Error("Provider rejected request"), false, false],
])("retains provider failures without invoking the action again: %s", async (error, storage, outcomeUnknown) => {
	const execute = vi.fn(() => {
		throw error
	})
	const calls = new JobProviderCalls(execute)
	const args = { command: "start", id: "failure", input: input() }
	await calls.request("user-1", args)
	await vi.waitFor(async () =>
		expect((await calls.request("user-1", { command: "status", id: "failure" })).status).toBe("done"),
	)
	expect((await calls.request("user-1", args)).failure).toEqual({ message: error.message, storage, outcomeUnknown })
	expect(execute).toHaveBeenCalledTimes(1)
})

it("a disconnected HTTP caller leaves the physical handle and outcome available to replacement Core", async () => {
	let finish!: (value: unknown) => void
	let signal!: AbortSignal
	render.image.mockImplementation((_job, physicalSignal: AbortSignal) => {
		signal = physicalSignal
		return new Promise((resolve) => {
			finish = resolve
		})
	})
	const server = createServer((incoming, outgoing) => {
		void (async () => {
			const chunks: Buffer[] = []
			for await (const chunk of incoming as AsyncIterable<Buffer | string>)
				chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
			const response = await ownerEffect(
				new Request("http://private/_clara/effects", {
					method: "POST",
					body: Buffer.concat(chunks),
				}),
			)
			outgoing.writeHead(response.status, { "Content-Type": "application/json" })
			outgoing.end(Buffer.from(await response.arrayBuffer()))
		})().catch((error: unknown) => outgoing.destroy(error instanceof Error ? error : undefined))
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address() as { port: number }
	const args = { command: "start", id: "http-replacement", input: input() }
	const call = (args: Record<string, unknown>) => ({ action: "jobProvider", userId: "user-1", args })
	const lost = httpRequest({ hostname: "127.0.0.1", port: address.port, method: "POST" })
	lost.on("error", () => undefined)
	try {
		lost.end(JSON.stringify(call(args)))
		await vi.waitFor(() => expect(render.image).toHaveBeenCalledTimes(1))
		lost.destroy()
		expect(signal.aborted).toBe(false)
		const replacement = async (args: Record<string, unknown>) => {
			const response = await fetch(`http://127.0.0.1:${address.port}`, {
				method: "POST",
				body: JSON.stringify(call(args)),
			})
			expect(response.status).toBe(200)
			const reply = (await response.json()) as { value: Record<string, unknown> }
			return decodeGoValues(reply.value)
		}
		expect(await replacement(args)).toMatchObject({ status: "running" })
		finish({ ok: true, text: "Original output", data: { negativeZero: -0, infinity: Infinity } })
		let accepted: Record<string, unknown> = {}
		await vi.waitFor(async () => {
			accepted = await replacement({ command: "status", id: args.id })
			expect(accepted.status).toBe("done")
		})
		expect(accepted.value).toEqual({
			ok: true,
			text: "Original output",
			data: { negativeZero: -0, infinity: Infinity },
		})
		expect(await replacement(args)).toEqual(accepted)
		expect(render.image).toHaveBeenCalledTimes(1)
		expect(await replacement({ command: "ack", id: args.id, receipt: accepted.receipt })).toMatchObject({
			status: "missing",
		})
	} finally {
		finish?.(null)
		lost.destroy()
		server.closeAllConnections()
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
	}
})
