import { randomUUID } from "node:crypto"
import { imageRenderArgs, nativeImageRenderArgs } from "../../../../server/native-image-test-support"
import { join } from "node:path"
import { CLARA_DIR } from "../../core/paths"
import { domainQueryAsync } from "../../core/domain-client"
import { completeNativeModel, nativeChatModel } from "../../chat/native-model-test-support"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { getToolJobStore } from "./runtime-store"
import { testCoreOwnerDiagnostic } from "../../../../server/test-core-owner"
import { resetTestChatFiles } from "../../chat/file-test-support"
import { fixtureRunRecord } from "../../chat/file-test-support"

import { fixtureQueueRecord } from "../../chat/file-test-support"
import { fixtureAllRows } from "../../chat/file-test-support"
import { chatStore } from "../../chat/file-store"
import { fixtureSession, fixtureMessage } from "../../chat/file-test-support"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { normalizeContent, serializeContent } from "../../../../../apps/clara-ui/src/browser/index.js"
import { currentUserId } from "../../core/users"
import type { ToolResult } from "../types"
import {
	abortChatRun,
	createPersistentChatRun,
	finishRun,
	getChatRun,
	runningChatSessionIds,
	type ChatRun,
} from "../../chat/run-state"
import { saveAssetBuffer } from "../../chat/assets"
vi.mock("../../chat/tool-result-files", async (original) => ({
	...(await original<typeof import("../../chat/tool-result-files")>()),
	materializeToolResult: (i: { result: string }) => ({ contextResult: i.result }),
}))
let model: Awaited<ReturnType<typeof nativeChatModel>>
let service: typeof import("./service")
let owner: {
	userId: string
	sessionId: string
	runId: string
	messageId: number
	workspace: string
}
const runs: ChatRun[] = []
async function holdRun(sessionId = "chat") {
	const run = await createPersistentChatRun(sessionId)
	runs.push(run)
	return run
}
async function finishHeldRuns() {
	for (const run of runs.splice(0)) if (run.status === "running") await finishRun(run, "done")
}
let resolve!: (result: ToolResult) => void
let marker: string, gate: string, failureFile: string
function providerArgs(prompt = "Controlled image") {
	const args = nativeImageRenderArgs(marker, gate, failureFile)
	args.prompt = prompt
	args.parameters.prompt = prompt
	return args
}
beforeEach(async () => {
	resetTestChatFiles(chatStore())
	model = await nativeChatModel()
	mkdirSync(join(CLARA_DIR, "agents"), { recursive: true })
	mkdirSync(join(CLARA_DIR, "skills/chosen-skill"), { recursive: true })
	writeFileSync(
		join(CLARA_DIR, "CONTEXT.md"),
		"{{AGENT_INSTRUCTIONS}} {{SKILL}}{{CHAT_MESSAGES}}{{RECOVERY_OBSERVATIONS}}{{#FORMAT_RECOVERY}}<clara_runtime>\n{{DATA}}\n</clara_runtime>{{/FORMAT_RECOVERY}}",
	)
	for (const name of ["chosen-agent", "first", "second"])
		writeFileSync(join(CLARA_DIR, "agents", name + ".md"), `---\nname: ${name}\n---\nAGENT_${name}`)
	writeFileSync(join(CLARA_DIR, "skills/chosen-skill/SKILL.md"), "---\nname: Chosen skill\n---\nSELECTED_SKILL")
	vi.clearAllMocks()
	marker = join(CLARA_DIR, `service-provider-${randomUUID()}`)
	gate = marker + ".continue"
	failureFile = marker + ".failure"
	resolve = (result) => {
		if (!result.ok) writeFileSync(failureFile, JSON.stringify({ error: result.text, outcomeUnknown: false }))
		writeFileSync(gate, "continue")
	}
	fixtureSession(chatStore(), "chat", "chat", 1, 1, null)
	const messageId = Number(
		fixtureMessage(
			chatStore(),
			"chat",
			"assistant",
			serializeContent({
				version: 2,
				parts: [{ type: "tool_call", id: "call", name: "image_render", args: {} }],
			}),
			Date.now(),
		),
	)
	owner = { userId: currentUserId(), sessionId: "chat", runId: "origin", messageId, workspace: "/tmp" }
	service = await import("./service")
})
afterEach(async () => {
	resolve?.({ ok: true, text: "Settled during test cleanup" })
	await service.stopToolJobs()
	for (const session of runningChatSessionIds()) {
		const run = getChatRun(null, session)!
		await abortChatRun(run)
		await waitNative(run)
	}
	await finishHeldRuns()
	await model.close()
	vi.restoreAllMocks()
})
async function waitNative(run: ChatRun) {
	const reply = await domainQueryAsync({ domain: "chat-execution", command: "wait", user: run.userId, id: run.id })
	if (reply.error) throw new Error(reply.error)
}
async function continuation(index = 0) {
	await vi.waitFor(() => expect(model.inputs.length).toBeGreaterThan(index))
	return model.inputs[index]
}
async function finishContinuation(index = 0) {
	const run = getChatRun(null, "chat")!
	completeNativeModel(model.requests[index], "Recovered accepted work.")
	await waitNative(run)
}
async function settle() {
	await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("x"), { timeout: 5000 })
}
it("continues healthy failure delivery when damaged checkpoints defer cleanup", async () => {
	getToolJobStore()
	const id = `checkpoint:${"0".repeat(64)}`
	chatStore().update("chat", (chat) => {
		;((chat.state ??= {}).checkpoints ??= {})[id] = false
	})
	const saved = readFileSync(chatStore().path("chat"), "utf8")
	fixtureSession(chatStore(), "healthy", "Healthy")
	const jobs = getToolJobStore()
	const job = jobs.create({
		name: "fixture",
		callId: "healthy-failure",
		args: {},
		owner: { ...owner, sessionId: "healthy", messageId: undefined },
		resources: [],
		dependencies: [],
	})
	jobs.finish(job.id, "failed", { ok: false, text: "Healthy failure remains runnable" })
	service.startToolJobs()
	expect(JSON.stringify((await continuation()).messages)).toContain("Healthy failure remains runnable")
	expect(testCoreOwnerDiagnostic()).toContain("Tool checkpoint cleanup deferred; saved work preserved:")
	expect(readFileSync(chatStore().path("chat"), "utf8")).toBe(saved)
})
// The exact uninterruptible success and display warning are ported to
// TestNativeExecutionRetainsLateImageSuccessAfterCancelOrShutdown. This public
// facade check uses a real OS process, whose cancellation remains uncertain.
it("closes admission during shutdown and retains an interrupted process for recovery", async () => {
	const { RuntimeShutdownError } = await import("../../core/shutdown")
	const job = await service.enqueueToolJob({
		name: "image_render",
		args: providerArgs(),
		callId: "closing",
		owner,
		resources: [],
		dependencies: [],
	})
	await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("x"), { timeout: 5000 })
	const store = getToolJobStore()
	const stopping = service.stopToolJobs()
	await expect(
		service.enqueueToolJob({
			name: "image_render",
			args: imageRenderArgs(),
			callId: "late",
			owner,
			resources: [],
			dependencies: [],
		}),
	).rejects.toBeInstanceOf(RuntimeShutdownError)
	await stopping
	resolve({ ok: true, text: "completed during shutdown" })
	expect(store.get(job.id)).toMatchObject({
		status: "unknown",
		result: { ok: false, text: "The operation was aborted", data: { outcomeUnknown: true, image_job_id: job.id } },
	})
	expect(readFileSync(marker, "utf8")).toBe("x")
})
async function dispatch() {
	return service.dispatchToolJob({
		name: "image_render",
		args: providerArgs("sky"),
		callId: "call",
		owner,
		resources: [],
		dependencies: [],
	})
}
it.each([
	["image", "image/png"],
	["video", "video/mp4"],
])("attaches a completed %s to the original message exactly once", async (type, mimeType) => {
	const store = getToolJobStore()
	const job = store.create({
		name: "image_render",
		args: imageRenderArgs(),
		callId: "call",
		owner,
		resources: [],
		dependencies: [],
	})
	store.claim(job.id)
	const id = job.id
	const asset = await saveAssetBuffer(Buffer.from("Stored attachment"), {
		id: type,
		filename: type + ".bin",
		mimeType,
		source: "tool",
	})
	const prior = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	const priorContent = normalizeContent(prior.content)
	priorContent.parts.push({
		type: type as "image" | "video",
		assetId: asset.id,
		filename: asset.filename,
		mimeType,
		url: asset.url,
	})
	chatStore().updateMessage(
		chatStore().findMessage(owner.messageId)!.chat.metadata.id,
		owner.messageId,
		(message) => {
			message.content = normalizeContent(serializeContent(priorContent))
		},
	)
	store.finish(id, "succeeded", {
		ok: true,
		text: "Image generated.",
		attachments: [{ assetId: asset.id, filename: "message-label.png" }],
	})
	await service.waitForToolJob(id)
	await vi.waitFor(() => {
		expect(store.files.get(id)?.archived).toBe(true)
	})
	const row = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	const parts = normalizeContent(row.content).parts
	expect(parts).toContainEqual(expect.objectContaining({ type, assetId: asset.id, filename: "message-label.png" }))
	expect(parts.filter((part) => part.type === type)).toHaveLength(2)
	expect(parts.filter((p) => p.type === "tool_result" && p.id === "call")).toHaveLength(1)
	expect(parts.filter((p) => p.type === "tool_result" && p.id.startsWith("job-result:"))).toHaveLength(0)
	await new Promise((done) => setTimeout(done, 300))
	const delivered = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	expect(normalizeContent(delivered.content).parts.filter((part) => part.type === type)).toHaveLength(2)
	expect(existsSync(marker)).toBe(false)
	expect(store.failures()).toEqual([])
	const { dispatchToolFailures } = await import("../../chat/tool-job-failures")
	await dispatchToolFailures()
	expect(model.inputs).toHaveLength(0)
})
it("returns real data for wait rather than treating acceptance as the result", async () => {
	let finished = false
	const promise = dispatch().then((result) => {
		finished = true
		return result
	})
	await settle()
	expect(finished).toBe(false)
	resolve({ ok: true, text: "Generated", data: { asset_id: "actual-image" } })
	const id = getToolJobStore().list()[0].id
	expect((await promise).data?.asset_id).toBe(id)
	expect(readFileSync(join(CLARA_DIR, "users", owner.userId, "assets", `${id}.png`))).toEqual(
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
			"base64",
		),
	)
})
it("recovers an interrupted failure without fabricating a user message and consumes it once", async () => {
	const waiting = dispatch()
	await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("x"), { timeout: 5000 })
	fixtureRunRecord(chatStore(), owner.runId, "Interrupted", "chat", "interrupted", 1, 1)
	// Establish an active run before failure publication can dispatch a continuation.
	const busy = await holdRun()
	resolve({ ok: false, text: "GPU worker failed" })
	await waiting
	await vi.waitFor(() => {
		expect(getToolJobStore().failures()).toHaveLength(1)
	})
	const events = await import("../../chat/tool-job-failures")
	await events.dispatchToolFailures()
	expect(model.inputs).toHaveLength(0)
	await finishRun(busy, "done")
	await events.dispatchToolFailures()
	expect(JSON.stringify((await continuation()).messages)).toContain("GPU worker failed")
	await finishContinuation()
	await events.dispatchToolFailures()
	expect(model.inputs).toHaveLength(1)

	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 0 })
	expect(await events.hasToolJobFailures("chat")).toBe(false)
})
it("restores a wait result and schedules continuation when its original run was interrupted", async () => {
	const promise = dispatch()
	await settle()
	fixtureRunRecord(chatStore(), owner.runId, "Tool wait", "chat", "interrupted", Date.now(), Date.now())
	resolve({ ok: true, text: "Restored result", data: { value: 42 } })
	await promise
	const store = getToolJobStore()
	await vi.waitFor(() => {
		expect(store.failures()).toHaveLength(1)
	})
	const row = fixtureAllRows(chatStore())
		.filter((row) => row.id === owner.messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	expect(normalizeContent(row.content).parts.filter((p) => p.type === "tool_result" && p.id === "call")).toHaveLength(
		1,
	)
	expect(store.failures()[0]?.kind).toBe("resume")
	await new Promise((done) => setTimeout(done, 300))
	expect(store.failures()).toHaveLength(1)
})
it("does not enqueue a second resume when queue recovery already supplied the wait result", async () => {
	const waiting = dispatch()
	await settle()
	const store = getToolJobStore()
	const job = store.list()[0]
	fixtureRunRecord(chatStore(), owner.runId, "Original", "chat", "interrupted", 1, 1)
	fixtureQueueRecord({
		request_id: "request",
		session_id: "chat",
		content: "{}",
		options: JSON.stringify({ resumeJobIds: [job.id] }),
		status: "running",
		message_id: null,
		run_id: "resumed",
		error: null,
		created_at: 1,
	})
	resolve({ ok: true, text: "Restored result" })
	await waiting
	await vi.waitFor(() => {
		expect(store.files.get(job.id)?.archived).toBe(true)
	})
	expect(store.failures()).toEqual([])
})
it("retains the originating agent, skill and generation options for an idle failure", async () => {
	const options = { agentId: "chosen-agent", skillId: "chosen-skill", temperature: 0.65, maxTokens: 2048 }
	const waiting = service.dispatchToolJob({
		name: "image_render",
		args: providerArgs("sky"),
		callId: "call",
		owner: { ...owner, continuation: options },
		resources: [],
		dependencies: [],
	})
	await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("x"), { timeout: 5000 })
	fixtureRunRecord(chatStore(), owner.runId, "Interrupted", "chat", "interrupted", 1, 1)
	resolve({ ok: false, text: "Worker failed" })
	await waiting
	await vi.waitFor(() => {
		expect(getToolJobStore().failures()).toHaveLength(1)
	})
	const events = await import("../../chat/tool-job-failures")
	await events.dispatchToolFailures()
	const input = await continuation()
	expect(input).toMatchObject({ temperature: 0.65, max_tokens: 2048 })
	expect(JSON.stringify(input.messages)).toContain("AGENT_chosen-agent")
	expect(JSON.stringify(input.messages)).toContain("SELECTED_SKILL")
	expect(JSON.stringify(input.messages)).toContain("Worker failed")
})
it("dispatches orphaned results with different agent options as separate continuations", async () => {
	const store = getToolJobStore()
	const first = store.create({
		name: "action",
		args: {},
		callId: "one",
		owner: { ...owner, continuation: { agentId: "first" } },
		resources: [],
		dependencies: [],
	})
	const second = store.create({
		name: "action",
		args: {},
		callId: "two",
		owner: { ...owner, continuation: { agentId: "second" } },
		resources: [],
		dependencies: [],
	})
	store.finish(first.id, "failed", { ok: false, text: "First failed" })
	store.finish(second.id, "failed", { ok: false, text: "Second failed" })
	store.enqueueResume(first.id)
	store.enqueueResume(second.id)
	const events = await import("../../chat/tool-job-failures")
	await events.dispatchToolFailures()
	const firstInput = JSON.stringify((await continuation()).messages)
	expect(firstInput).toContain("AGENT_first")
	expect(firstInput).toContain("First failed")
	expect(firstInput).not.toContain("Second failed")
	await finishContinuation()
	await events.dispatchToolFailures()
	const secondInput = JSON.stringify((await continuation(1)).messages)
	expect(secondInput).toContain("AGENT_second")
	expect(secondInput).toContain("Second failed")
	await finishContinuation(1)
	expect(store.failures()).toEqual([])
	await events.dispatchToolFailures()
	expect(model.inputs).toHaveLength(2)
})
it("cancels a run without loading already-delivered results from history", async () => {
	const store = getToolJobStore()
	const old = store.create({
		name: "action",
		args: {},
		callId: "old",
		owner,
		resources: [],
		dependencies: [],
	})
	store.finish(old.id, "succeeded", { ok: true, text: "Historical output" })
	store.markDelivered(old.id)
	const job = store.create({
		name: "action",
		args: {},
		callId: "new",
		owner,
		resources: [],
		dependencies: [],
	})
	await service.cancelRunToolJobs(owner.runId)
	expect(store.getMetadata(job.id)?.status).toBe("cancelled")
	expect(store.files.get(old.id)?.archived).toBe(true)
})
