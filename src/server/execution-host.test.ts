import { startTestPhoneDisplay } from "./native-display-test-support"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { existsSync, renameSync, readFileSync, writeFileSync } from "node:fs"
import { beforeAll, afterAll, beforeEach, afterEach, expect, it, vi } from "vitest"
import { nativeImageRenderArgs, imageResult } from "./native-image-test-support"
import { jobProviderEffect } from "./native-physical-test-support"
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

let marker: string, gate: string | undefined, beforeResult: string
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
function providerIds(): string[] {
	return existsSync(marker + ".ids")
		? readFileSync(marker + ".ids", "utf8")
				.trim()
				.split("\n")
		: []
}
function holdProvider() {
	gate = marker + ".continue"
	const finish = () => writeFileSync(gate!, "continue")
	releases.push(finish)
	return finish
}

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
	const args = nativeImageRenderArgs(marker, gate)
	args.pipeline.sources["controlled-render.sh"] =
		`exec 2>/dev/null
trap ${quote(`printf x >> ${quote(marker + ".cancelled")}; exit 0`)} TERM
printf '%s\n' "\${PWD##*/}" >> ${quote(marker + ".ids")}
` +
		args.pipeline.sources["controlled-render.sh"] +
		beforeResult
	return {
		name: "image_render",
		callId: randomUUID(),
		args: args as Record<string, unknown>,
		owner: { userId: "user-1", runId: randomUUID(), workspace: join(CLARA_DIR, "users", "user-1") },
		resources: ["test:gpu"],
		dependencies: [],
	}
}

let supervisor: Promise<unknown>
const releases: (() => void)[] = []
beforeEach(async () => {
	marker = join(CLARA_DIR, `host-provider-${randomUUID()}`)
	gate = undefined
	beforeResult = ""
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
	const id = providerIds()[0]
	await vi.waitFor(() => expect(existsSync(join(CLARA_DIR, "users", "user-1", "actions", `${id}.md`))).toBe(false), {
		timeout: 5000,
	})
	await restartTestCoreOwner()
	release()
	const result = await waiting
	expect(result.id).toBe(id)
	expect(result.result).toEqual(imageResult(id))
	expect(providerIds()).toHaveLength(1)
})

it("runs a physical provider through the actual Go host with its canonical result", async () => {
	const job = await native<ToolJob>("dispatch", { input: input() })
	expect(job.status).toBe("succeeded")
	expect(job.result).toEqual(imageResult(job.id))
	expect(providerIds()).toHaveLength(1)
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
	expect(providerIds()).toEqual([])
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
	expect(providerIds()).toEqual([])
})

it("retains selected tool context while queued across actual Core replacement", async () => {
	const finish = holdProvider()
	const holder = native<ToolJob>("dispatch", { input: input() })
	await vi.waitFor(() => expect(providerIds()).toHaveLength(1), { timeout: 5000 })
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
	expect(providerIds()).toHaveLength(1)
	finish()
	await holder
	const completed = await waiting
	expect(completed.status, completed.result?.text).toBe("succeeded")
	expect(completed.result?.text).toContain("Original selected instructions")
	expect(completed.result?.text).not.toContain("Later unrelated instructions")
	expect(providerIds()).toHaveLength(1)
})

it("uses the public service facade to dispatch through the native owner", async () => {
	const result = await dispatchToolJob(input())
	expect(result).toEqual(imageResult(providerIds()[0]))
	expect(providerIds()).toHaveLength(1)
})

it("drains the native owner after its lifecycle observer disconnects", async () => {
	const finish = holdProvider()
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
	await vi.waitFor(() => expect(providerIds()).toHaveLength(1))
	disconnect()
	await vi.waitFor(() =>
		expect(warning).toHaveBeenCalledWith("Native tool supervision needs recovery:", expect.any(GoTransportError)),
	)
	const stopping = stopToolJobs()
	await vi.waitFor(() => expect(existsSync(marker + ".cancelled")).toBe(true), { timeout: 1000 })
	finish()
	await stopping
	expect(getToolJobStore().get(job.id)).toMatchObject({
		status: "unknown",
		result: { ok: false, text: "The operation was aborted", data: { outcomeUnknown: true, image_job_id: job.id } },
	})
	expect(providerIds()).toHaveLength(1)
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
	expect(await dispatchToolJob(input())).toEqual(imageResult(providerIds()[0]))
	expect(starts).toBe(2)
	await stopToolJobs()
	expect(providerIds()).toHaveLength(1)
})

it("public dispatch cancellation targets its original native invocation", async () => {
	const finish = holdProvider()
	const caller = new AbortController()
	const pending = dispatchToolJob({ ...input(), signal: caller.signal })
	await vi.waitFor(() => expect(providerIds()).toHaveLength(1))
	const rejected = expect(pending).rejects.toThrow("User stopped waiting")
	caller.abort(new Error("User stopped waiting"))
	await rejected
	await vi.waitFor(() => expect(existsSync(marker + ".cancelled")).toBe(true))
	const id = providerIds()[0]
	const waiting = native<ToolJob>("wait", { id })
	finish()
	const completed = await waiting
	expect(completed.status).toBe("unknown")
	expect(completed.result).toMatchObject({
		ok: false,
		text: "The operation was aborted",
		data: { outcomeUnknown: true, image_job_id: id },
	})
	expect(providerIds()).toHaveLength(1)
})

it("caller shutdown leaves accepted work for native drain rather than requesting user cancellation", async () => {
	const finish = holdProvider()
	const caller = new AbortController()
	const pending = dispatchToolJob({ ...input(), signal: caller.signal })
	await vi.waitFor(() => expect(providerIds()).toHaveLength(1), { timeout: 5000 })
	const rejected = expect(pending).rejects.toBeInstanceOf(RuntimeShutdownError)
	caller.abort(new RuntimeShutdownError())
	await rejected
	expect(existsSync(marker + ".cancelled")).toBe(false)
	const id = providerIds()[0]
	expect(getToolJobStore().getMetadata(id)).toMatchObject({ status: "running", cancelRequested: false })
	const completed = native<ToolJob>("wait", { id })
	const stopping = stopToolJobs()
	await vi.waitFor(() => expect(existsSync(marker + ".cancelled")).toBe(true))
	finish()
	await stopping
	expect((await completed).result).toMatchObject({
		ok: false,
		text: "The operation was aborted",
		data: { outcomeUnknown: true, image_job_id: id },
	})
	expect(providerIds()).toHaveLength(1)
})

it("abandoning a public wait closes only its observation, preserving the physical job", async () => {
	const finish = holdProvider()
	const job = await enqueueToolJob(input())
	await vi.waitFor(() => expect(providerIds()).toHaveLength(1), { timeout: 5000 })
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
	expect(existsSync(marker + ".cancelled")).toBe(false)
	const completion = waitForToolJob(job.id)
	await vi.waitFor(() =>
		expect(domainObservations().active.some((call) => call.command === "wait" && call.id === job.id)).toBe(true),
	)
	finish()
	expect((await completion).text).toContain("Image job: " + providerIds()[0])
	expect(providerIds()).toHaveLength(1)
})

it("keeps a physical lease and invocation through an actual Core SIGKILL", async () => {
	const finish = holdProvider()
	const request = input()
	const waiting = native<ToolJob>("dispatch", { input: request })
	await vi.waitFor(() => expect(providerIds()).toHaveLength(1))
	const processes = await restartTestCoreOwner()
	expect(processes.after).not.toBe(processes.before)
	const second = native<ToolJob>("dispatch", { input: input() })
	// Replacing Core must neither cancel the accepted provider nor admit a
	// successor using the same host-wide physical resource.
	await new Promise((resolve) => setTimeout(resolve, 300))
	expect(providerIds()).toHaveLength(1)
	finish()
	const original = await waiting
	expect(original.status).toBe("succeeded")
	expect(original.result?.text).toContain("Image job: " + providerIds()[0])
	expect((await second).status).toBe("succeeded")
	expect(providerIds()).toHaveLength(2)
})

it("cancels the original physical process and retains its uncertain outcome", async () => {
	const finish = holdProvider()
	const request = input()
	const waiting = native<ToolJob>("dispatch", { input: request })
	await vi.waitFor(() => expect(providerIds()).toHaveLength(1))
	const cancelling = native<ToolJob>("cancel-input", { input: request })
	await vi.waitFor(() => expect(existsSync(marker + ".cancelled")).toBe(true))
	finish()
	expect((await waiting).status).toBe("unknown")
	expect((await cancelling).status).toBe("unknown")
	expect(providerIds()).toHaveLength(1)
})

it("cancellation before dispatch cannot start an action", async () => {
	const request = input()
	expect((await native<ToolJob>("cancel-input", { input: request })).status).toBe("cancelled")
	await restartTestCoreOwner()
	expect((await native<ToolJob>("dispatch", { input: request })).status).toBe("cancelled")
	expect(providerIds()).toEqual([])
})

// The uninterruptible accepted image and pending stop across owner replacement
// are ported to TestNativeExecutionRetainsLateImageSuccessAfterCancelOrShutdown
// and TestNativeExecutionPendingStopSurvivesCoreReplacementWithoutDispatchingQueuedWork.
// Public cancellation checks above use real OS processes and preserve uncertainty.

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
	expect(providerIds()).toEqual([])
	expect(getToolJobStore().getMetadata(queued.id)?.status).toBe("queued")
	await native("cancel", { id: queued.id })
})

it("rejects a different profile before physical invocation", async () => {
	const request = input()
	request.owner.userId = "clara"
	await expect(native("dispatch", { input: request })).rejects.toThrow("owner")
	expect(providerIds()).toEqual([])
})

it("retains a returned outcome through source loss and an actual Core replacement", async () => {
	const actions = join(CLARA_DIR, "users", "user-1", "actions")
	const unavailable = `${actions}-held-${randomUUID()}`
	const restore = () => {
		if (existsSync(unavailable) && !existsSync(actions)) renameSync(unavailable, actions)
	}
	releases.push(restore)
	beforeResult = `\n/bin/mv ${quote(actions)} ${quote(unavailable)}\n`
	const request = input()
	const waiting = native<ToolJob>("dispatch", { input: request })
	await vi.waitFor(() => expect(providerIds()).toHaveLength(1))
	const id = providerIds()[0]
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
	expect(job.result?.text).toContain("Image job: " + providerIds()[0])
	expect(providerIds()).toHaveLength(1)
})

let phone: Awaited<ReturnType<typeof startTestPhoneDisplay>>
beforeAll(async () => {
	phone = await startTestPhoneDisplay({ online: true, mode: "media" })
})
afterAll(async () => {
	await phone?.close()
})
