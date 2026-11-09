import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { existsSync, renameSync, readFileSync } from "node:fs"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { imageRenderArgs, imageResult } from "./native-image-test-support"
import { jobProviderEffect } from "./job-effects"
import { CLARA_DIR } from "$lib/server/core/paths"
import {
	domainQueryAsync,
	domainObservations,
	executionHostIdentity,
	domainTransport,
} from "$lib/server/core/domain-client"
import { conversationObservations } from "$lib/server/chat/conversation-engine"
import {
	enableTestCoreEffects,
	restartTestCoreOwner,
	testCoreOwnerDiagnostic,
	interceptTestCoreEffect,
} from "./test-core-owner"
import { GoTransportError } from "$lib/server/core/go-engine"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import { dispatchToolJob, enqueueToolJob, waitForToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import type { ToolJob } from "$lib/server/tools/jobs/model"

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

async function native<T>(command: string, fields: Record<string, unknown> = {}): Promise<T> {
	const reply = await domainQueryAsync<T>({
		domain: "execution-host",
		command,
		user: "user-1",
		executionHost: executionHostIdentity,
		checkpoint: conversationObservations(),
		facts: { workflows: ["foreach", "repeat", "spawn_clara_agent", "consult_magi"] },
		...fields,
	})
	if (reply.conversation) conversationObservations(reply.conversation)
	if (reply.error) throw new Error(reply.error)
	return reply.result
}

function input() {
	return {
		name: "image_render",
		callId: randomUUID(),
		args: imageRenderArgs("Controlled provider") as Record<string, unknown>,
		owner: { userId: "user-1", runId: randomUUID(), workspace: join(CLARA_DIR, "users", "user-1") },
		resources: ["test:gpu"],
		dependencies: [],
	}
}

let supervisor: Promise<unknown>
const releases: (() => void)[] = []
beforeEach(async () => {
	physical.image.mockReset()
	await enableTestCoreEffects(CLARA_DIR)
	await native("start")
	supervisor = native("supervise", { callId: `supervisor:${randomUUID()}` })
})
afterEach(async () => {
	interceptTestCoreEffect()
	vi.restoreAllMocks()
	for (const release of releases.splice(0)) release()
	await stopToolJobs()
	await native("stop")
	await supervisor
})

it("returns the retained reply after Core dies with an already-retired canonical job", async () => {
	physical.image.mockResolvedValue({ ok: true, text: "Original reply retained before HTTP acknowledgement" })
	const callId = `retired-reply:${randomUUID()}`
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	releases.push(release)
	let paused = false
	const transport = domainTransport.async.bind(domainTransport)
	vi.spyOn(domainTransport, "async").mockImplementation(async (request) => {
		const reply = await transport(request)
		if (!paused && request.callId === callId) {
			paused = true
			await held
			// The native HTTP request finished; lose its response before the caller
			// consumes it, after background delivery has retired its canonical job.
			throw new GoTransportError("Controlled loss of the final HTTP reply")
		}
		return reply
	})
	const waiting = native<ToolJob>("dispatch", { input: input(), callId })
	await vi.waitFor(() => expect(paused).toBe(true), { timeout: 5000 })
	const id = (physical.image.mock.calls[0][0] as ToolJob).id
	await vi.waitFor(() => expect(existsSync(join(CLARA_DIR, "users", "user-1", "actions", `${id}.md`))).toBe(false), {
		timeout: 5000,
	})
	await restartTestCoreOwner()
	release()
	const result = await waiting
	expect(result.id).toBe(id)
	expect(result.result).toEqual(imageResult(id))
	expect(physical.image).toHaveBeenCalledTimes(1)
})

it("runs a physical provider through the actual Go host with its canonical result", async () => {
	physical.image.mockResolvedValue({ ok: true, text: "Rendered once", data: { assetId: "original" } })
	const job = await native<ToolJob>("dispatch", { input: input() })
	expect(job.status).toBe("succeeded")
	expect(job.result).toEqual(imageResult(job.id))
	expect(physical.image).toHaveBeenCalledTimes(1)
})

it("preserves literal content when dispatching a callback without a registered context", async () => {
	const original = input()
	const path = join(CLARA_DIR, "users", "user-1", `literal-${randomUUID()}.txt`)
	const content = "Literal PLAYBOOK_CWD and Playbook_CWD() in file contents"
	const result = await dispatchToolJob({
		...original,
		name: "write_file",
		args: { path, content },
		owner: { ...original.owner, profile: "playbooks" },
		resources: [],
	})
	expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
	expect(readFileSync(path, "utf8")).toBe(content)
})

it("dispatches a native registry callback through the same canonical job owner", async () => {
	const original = input()
	const request = { ...original, owner: { ...original.owner, profile: "playbooks" } }
	request.name = "write_file"
	const path = join(CLARA_DIR, "users", "user-1", `execution-${randomUUID()}.txt`)
	request.args = { path, content: "Written by the native registry", append: "on" }
	const completed = await native<ToolJob>("dispatch", { input: request })
	expect(completed.status, `${completed.result?.text}\n${testCoreOwnerDiagnostic()}`).toBe("succeeded")
	expect(completed.result?.ok).toBe(true)
	expect(readFileSync(path, "utf8")).toBe("Written by the native registry")
	expect(physical.image).not.toHaveBeenCalled()
	await vi.waitFor(() =>
		expect(domainObservations({ lookupCall: `${request.owner.runId}:${request.callId}` }).active).toEqual([]),
	)
})

it("direct native acknowledgement after Core replacement cannot resurrect a completed tool receipt", async () => {
	const original = input()
	const request = { ...original, owner: { ...original.owner, profile: "playbooks" }, name: "write_file" }
	const path = join(CLARA_DIR, "users", "user-1", `ack-${randomUUID()}.txt`)
	request.args = { path, content: "Append exactly once", append: true }
	const invocation = `${request.owner.runId}:${request.callId}`
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	releases.push(release)
	let paused = false
	interceptTestCoreEffect(async (request) => {
		const pending = (request.args as { pending?: Record<string, unknown> } | undefined)?.pending
		if (!paused && request.action === "domainObservations" && pending?.callId === invocation && pending.completed) {
			paused = true
			await held
		}
	})
	const waiting = native<ToolJob>("dispatch", { input: request })
	await vi.waitFor(() => expect(paused).toBe(true), { timeout: 5000 })
	expect(readFileSync(path, "utf8")).toBe("Append exactly once")
	await restartTestCoreOwner()
	release()
	const completed = await waiting
	expect(completed.status, completed.result?.text).toBe("succeeded")
	await new Promise((resolve) => setTimeout(resolve, 600))
	expect(domainObservations({ lookupCall: invocation }).active).toEqual([])
	expect(readFileSync(path, "utf8")).toBe("Append exactly once")
})

it("retains native execution authorization before a built-in file mutation", async () => {
	const request = input()
	request.name = "write_file"
	const path = join(CLARA_DIR, "users", "user-1", `denied-${randomUUID()}.txt`)
	request.args = { path, content: "Must not be written" }
	const completed = await native<ToolJob>("dispatch", { input: request })
	expect(completed.status).toBe("failed")
	expect(completed.result?.text).toContain("advanced tools")
	expect(existsSync(path)).toBe(false)
	expect(physical.image).not.toHaveBeenCalled()
})

it("retains selected tool context while queued across actual Core replacement", async () => {
	let finish!: () => void
	const held = new Promise<void>((resolve) => {
		finish = resolve
	})
	releases.push(finish)
	physical.image.mockImplementation(async () => {
		await held
		return { ok: true, text: "Resource holder completed" }
	})
	const holder = native<ToolJob>("dispatch", { input: input() })
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledTimes(1), { timeout: 5000 })
	const request = input()
	request.name = "load_skill"
	request.args = { name: "selected-skill" }
	const toolContext = {
		skills: [
			{
				name: "selected-skill",
				description: "Selected before queue admission",
				content: "Original selected instructions",
			},
		],
		modelFacing: true,
		maxResultBytes: 4096,
	}
	const waiting = native<ToolJob>("dispatch", { input: request, toolContext })
	await vi.waitFor(() => {
		const retained = domainObservations({ lookupCall: `${request.owner.runId}:${request.callId}` }).active[0]
		expect(retained?.stage).toBe("registered")
	})
	toolContext.skills[0].content = "Later unrelated instructions"
	await restartTestCoreOwner()
	expect(physical.image).toHaveBeenCalledTimes(1)
	finish()
	await holder
	const completed = await waiting
	expect(completed.status, completed.result?.text).toBe("succeeded")
	expect(completed.result?.text).toContain("Original selected instructions")
	expect(completed.result?.text).not.toContain("Later unrelated instructions")
	expect(physical.image).toHaveBeenCalledTimes(1)
})

it("uses the public service facade to dispatch through the native owner", async () => {
	physical.image.mockResolvedValue({ ok: true, text: "Public service, native execution" })
	const result = await dispatchToolJob(input())
	expect(result).toEqual(imageResult((physical.image.mock.calls[0][0] as ToolJob).id))
	expect(physical.image).toHaveBeenCalledTimes(1)
})

it("drains the native owner after its lifecycle observer disconnects", async () => {
	let finish!: () => void
	let signal!: AbortSignal
	const held = new Promise<void>((resolve) => {
		finish = resolve
	})
	releases.push(finish)
	physical.image.mockImplementation(async (_job, providerSignal: AbortSignal) => {
		signal = providerSignal
		await held
		return { ok: true, text: "Original result retained through observer loss" }
	})
	let disconnect!: () => void
	const disconnected = new Promise<void>((resolve) => {
		disconnect = resolve
	})
	const transport = domainTransport.async.bind(domainTransport)
	vi.spyOn(domainTransport, "async").mockImplementation(async (request, observerSignal) => {
		if (request.domain === "execution-host" && request.command === "supervise") {
			await disconnected
			throw new GoTransportError("Lifecycle I/O worker disconnected", false)
		}
		return transport(request, observerSignal)
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const job = await enqueueToolJob(input())
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledOnce())
	disconnect()
	await vi.waitFor(() =>
		expect(warning).toHaveBeenCalledWith("Native tool supervision needs recovery:", expect.any(GoTransportError)),
	)
	let drained = false
	const stopping = stopToolJobs().then(() => {
		drained = true
	})
	await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 1000 })
	expect(signal.reason).toBeInstanceOf(RuntimeShutdownError)
	expect(drained).toBe(false)
	finish()
	await stopping
	expect(getToolJobStore().get(job.id)).toMatchObject({
		status: "succeeded",
		result: imageResult(
			(physical.image.mock.calls[0][0] as ToolJob).id,
			"Service shutting down; retain accepted work for recovery",
		),
	})
	expect(physical.image).toHaveBeenCalledOnce()
})

it("recovers a lost start acknowledgement and still drains the same native lifetime", async () => {
	const transport = domainTransport.async.bind(domainTransport)
	let starts = 0
	vi.spyOn(domainTransport, "async").mockImplementation(async (request, observerSignal) => {
		const reply = await transport(request, observerSignal)
		if (request.domain === "execution-host" && request.command === "start" && ++starts === 1) {
			throw new GoTransportError("Start accepted before its I/O worker disconnected", false)
		}
		return reply
	})
	physical.image.mockResolvedValue({ ok: true, text: "Original action after start recovery" })
	expect(await dispatchToolJob(input())).toEqual(imageResult((physical.image.mock.calls[0][0] as ToolJob).id))
	expect(starts).toBe(2)
	await stopToolJobs()
	expect(physical.image).toHaveBeenCalledOnce()
})

it("public dispatch cancellation targets its original native invocation", async () => {
	let finish!: () => void
	let signal!: AbortSignal
	const held = new Promise<void>((resolve) => {
		finish = resolve
	})
	releases.push(finish)
	physical.image.mockImplementation(async (_job, providerSignal: AbortSignal) => {
		signal = providerSignal
		await held
		return { ok: true, text: "Physical result preserved after local cancellation" }
	})
	const caller = new AbortController()
	const pending = dispatchToolJob({ ...input(), signal: caller.signal })
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledTimes(1))
	const rejected = expect(pending).rejects.toThrow("User stopped waiting")
	caller.abort(new Error("User stopped waiting"))
	await rejected
	await vi.waitFor(() => expect(signal.aborted).toBe(true))
	const id = (physical.image.mock.calls[0][0] as ToolJob).id
	const waiting = native<ToolJob>("wait", { id })
	finish()
	const completed = await waiting
	expect(completed.result?.text).toContain("Image job: " + (physical.image.mock.calls[0][0] as ToolJob).id)
	expect(physical.image).toHaveBeenCalledTimes(1)
})

it("caller shutdown leaves accepted work for native drain rather than requesting user cancellation", async () => {
	let finish!: () => void
	let signal!: AbortSignal
	const held = new Promise<void>((resolve) => {
		finish = resolve
	})
	releases.push(finish)
	physical.image.mockImplementation(async (_job, providerSignal: AbortSignal) => {
		signal = providerSignal
		await held
		return { ok: true, text: "Completed during shutdown" }
	})
	const caller = new AbortController()
	const pending = dispatchToolJob({ ...input(), signal: caller.signal })
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledOnce(), { timeout: 5000 })
	const rejected = expect(pending).rejects.toBeInstanceOf(RuntimeShutdownError)
	caller.abort(new RuntimeShutdownError())
	await rejected
	expect(signal.aborted).toBe(false)
	const id = (physical.image.mock.calls[0][0] as ToolJob).id
	expect(getToolJobStore().getMetadata(id)).toMatchObject({ status: "running", cancelRequested: false })
	const completed = native<ToolJob>("wait", { id })
	const stopping = stopToolJobs()
	await vi.waitFor(() => expect(signal.aborted).toBe(true))
	expect(signal.reason).toBeInstanceOf(RuntimeShutdownError)
	finish()
	await stopping
	expect((await completed).result?.text).toContain("Image job: " + (physical.image.mock.calls[0][0] as ToolJob).id)
	expect(physical.image).toHaveBeenCalledOnce()
})

it("abandoning a public wait closes only its observation, preserving the physical job", async () => {
	let finish!: () => void
	let signal!: AbortSignal
	const held = new Promise<void>((resolve) => {
		finish = resolve
	})
	releases.push(finish)
	physical.image.mockImplementation(async (_job, providerSignal: AbortSignal) => {
		signal = providerSignal
		await held
		return { ok: true, text: "Still running after observer disconnected" }
	})
	const job = await enqueueToolJob(input())
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledTimes(1), { timeout: 5000 })
	const caller = new AbortController()
	const pending = waitForToolJob(job.id, caller.signal)
	await vi.waitFor(() =>
		expect(domainObservations().active.some((call) => call.command === "wait" && call.id === job.id)).toBe(true),
	)
	const rejected = expect(pending).rejects.toThrow("Observation cancelled")
	caller.abort(new Error("Observation cancelled"))
	await rejected
	await vi.waitFor(() =>
		expect(domainObservations().active.some((call) => call.command === "wait" && call.id === job.id)).toBe(false),
	)
	expect(signal.aborted).toBe(false)
	const completion = waitForToolJob(job.id)
	await vi.waitFor(() =>
		expect(domainObservations().active.some((call) => call.command === "wait" && call.id === job.id)).toBe(true),
	)
	finish()
	expect((await completion).text).toContain("Image job: " + (physical.image.mock.calls[0][0] as ToolJob).id)
	expect(physical.image).toHaveBeenCalledTimes(1)
})

it("keeps a physical lease and invocation through an actual Core SIGKILL", async () => {
	let finish!: () => void
	const held = new Promise<void>((resolve) => {
		finish = resolve
	})
	releases.push(finish)
	physical.image.mockImplementation(async () => {
		await held
		return { ok: true, text: "Original accepted outcome" }
	})
	const request = input()
	const waiting = native<ToolJob>("dispatch", { input: request })
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledTimes(1))
	const processes = await restartTestCoreOwner()
	expect(processes.after).not.toBe(processes.before)
	const second = native<ToolJob>("dispatch", { input: input() })
	// Replacing Core must neither cancel the accepted provider nor admit a
	// successor using the same host-wide physical resource.
	await new Promise((resolve) => setTimeout(resolve, 300))
	expect(physical.image).toHaveBeenCalledTimes(1)
	finish()
	const original = await waiting
	expect(original.status).toBe("succeeded")
	expect(original.result?.text).toContain("Image job: " + (physical.image.mock.calls[0][0] as ToolJob).id)
	expect((await second).status).toBe("succeeded")
	expect(physical.image).toHaveBeenCalledTimes(2)
})

it("cancels the original physical invocation and preserves an uninterruptible result", async () => {
	let finish!: () => void
	let signal!: AbortSignal
	const held = new Promise<void>((resolve) => {
		finish = resolve
	})
	releases.push(finish)
	physical.image.mockImplementation(async (_job, physicalSignal: AbortSignal) => {
		signal = physicalSignal
		await held
		return { ok: true, text: "Completed despite cancellation" }
	})
	const request = input()
	const waiting = native<ToolJob>("dispatch", { input: request })
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledTimes(1))
	const cancelling = native<ToolJob>("cancel-input", { input: request })
	await vi.waitFor(() => expect(signal.aborted).toBe(true))
	finish()
	expect((await waiting).status).toBe("succeeded")
	expect((await cancelling).status).toBe("succeeded")
	expect(physical.image).toHaveBeenCalledTimes(1)
})

it("cancellation before dispatch cannot start an action", async () => {
	physical.image.mockResolvedValue({ ok: true, text: "Must not run" })
	const request = input()
	expect((await native<ToolJob>("cancel-input", { input: request })).status).toBe("cancelled")
	await restartTestCoreOwner()
	expect((await native<ToolJob>("dispatch", { input: request })).status).toBe("cancelled")
	expect(physical.image).not.toHaveBeenCalled()
})

it("recovers a pending stop across Core loss without dispatching queued work", async () => {
	let finish!: () => void
	let signal!: AbortSignal
	const held = new Promise<void>((resolve) => {
		finish = resolve
	})
	releases.push(finish)
	physical.image.mockImplementation(async (_job, providerSignal: AbortSignal) => {
		signal = providerSignal
		await held
		return { ok: true, text: "Accepted action settled during shutdown" }
	})
	const first = native<ToolJob>("dispatch", { input: input() })
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledTimes(1))
	const next = input()
	const queued = await native<ToolJob>("enqueue", { input: next })
	expect(queued.status).toBe("queued")
	const stopping = native("stop")
	await vi.waitFor(() => expect(signal.aborted).toBe(true))
	await restartTestCoreOwner()
	await new Promise((resolve) => setTimeout(resolve, 300))
	expect(physical.image).toHaveBeenCalledTimes(1)
	finish()
	await stopping
	await supervisor
	expect((await first).result?.text).toContain("Image job: " + (physical.image.mock.calls[0][0] as ToolJob).id)
	expect(physical.image).toHaveBeenCalledTimes(1)
	await native("start")
	supervisor = native("supervise")
	const completed = await native<ToolJob>("dispatch", { input: next })
	expect(completed.id).toBe(queued.id)
	expect(completed.status).toBe("succeeded")
	expect(physical.image).toHaveBeenCalledTimes(2)
})

it("a lost supervisor reply cannot reopen a stop already acknowledged before Core replacement", async () => {
	const callId = `closed-supervisor:${randomUUID()}`
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	releases.push(release)
	let paused = false
	const transport = domainTransport.async.bind(domainTransport)
	vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
		const reply = await transport(request, signal)
		if (!paused && request.callId === callId && request.command === "supervise") {
			paused = true
			await held
			throw new GoTransportError("Controlled loss of an already-closed lifecycle reply")
		}
		return reply
	})
	const subscription = native("supervise", { callId })
	await vi.waitFor(() => expect(domainObservations({ lookupCall: callId }).active[0]?.command).toBe("supervise"))
	await native("stop")
	await vi.waitFor(() => expect(paused).toBe(true))
	expect(domainObservations({ lookupCall: callId }).active[0]?.command).toBe("result")
	// A saved queue row can exist after shutdown, before another explicit start.
	const queued = getToolJobStore().create(input())
	await restartTestCoreOwner()
	release()
	expect(await subscription).toBe(true)
	await new Promise((resolve) => setTimeout(resolve, 300))
	expect(physical.image).not.toHaveBeenCalled()
	expect(getToolJobStore().getMetadata(queued.id)?.status).toBe("queued")
	await native("cancel", { id: queued.id })
})

it("rejects a different profile before physical invocation", async () => {
	physical.image.mockResolvedValue({ ok: true, text: "Must not run" })
	const request = input()
	request.owner.userId = "clara"
	await expect(native("dispatch", { input: request })).rejects.toThrow("owner")
	expect(physical.image).not.toHaveBeenCalled()
})

it("retains a returned outcome through source loss and an actual Core replacement", async () => {
	const actions = join(CLARA_DIR, "users", "user-1", "actions")
	const unavailable = `${actions}-held-${randomUUID()}`
	const restore = () => {
		if (existsSync(unavailable) && !existsSync(actions)) renameSync(unavailable, actions)
	}
	releases.push(restore)
	physical.image.mockImplementation(() => {
		renameSync(actions, unavailable)
		return Promise.resolve({ ok: true, text: "Already rendered before storage failed" })
	})
	const request = input()
	const waiting = native<ToolJob>("dispatch", { input: request })
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledTimes(1))
	const id = (physical.image.mock.calls[0][0] as ToolJob).id
	await vi.waitFor(async () => {
		const inventory = await jobProviderEffect({ command: "list" })
		expect(
			(inventory.calls as { status: string; input: { job: { id: string }; effect?: { kind: string } } }[]).some(
				(call) =>
					call.status === "done" &&
					call.input.job.id === id &&
					call.input.effect?.kind === "playbook-process",
			),
		).toBe(true)
	})
	await restartTestCoreOwner("SIGKILL")
	expect(existsSync(actions)).toBe(false)
	restore()
	const job = await waiting
	expect(job.status).toBe("succeeded")
	expect(job.result?.text).toContain("Image job: " + (physical.image.mock.calls[0][0] as ToolJob).id)
	expect(physical.image).toHaveBeenCalledTimes(1)
})
