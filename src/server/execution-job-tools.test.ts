import { imageRenderArgs, imageResult } from "./native-image-test-support"
import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { dispatchToolJob, enqueueToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession, fixtureMessage } from "$lib/server/chat/file-test-support"
import { readStoredToolResult } from "$lib/server/chat/tool-result-test-support"
import type { ToolJob } from "$lib/server/tools/jobs/model"
import { interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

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
let finish: (() => void) | undefined
beforeEach(() => {
	physical.image.mockReset()
	finish = undefined
})
afterEach(async () => {
	interceptTestCoreEffect()
	finish?.()
	await stopToolJobs()
	vi.restoreAllMocks()
})
function input(name: string, args: Record<string, unknown>) {
	return {
		name,
		args,
		callId: randomUUID(),
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: "/tmp" },
		resources: [],
		dependencies: [],
	}
}
const raw = { ok: true, text: "Original accepted image result", data: { values: [0, false, "literal"] } }
async function target() {
	physical.image.mockImplementation(
		() =>
			new Promise((resolve) => {
				finish = () => resolve(raw)
			}),
	)
	const job = await enqueueToolJob(input("image_render", imageRenderArgs()))
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledOnce(), { timeout: 5000 })
	return job
}

it("observes and waits through native job controls without resubmitting the target", async () => {
	const job = await target()
	const status = await dispatchToolJob(input("tool_job_status", { job_id: job.id }))
	expect(status).toMatchObject({
		ok: true,
		data: { job_id: job.id, status: "running", result_id: `job:${job.id}:result` },
	})
	const timedOut = await dispatchToolJob(input("tool_job_wait", { job_id: job.id, timeout_seconds: "0" }))
	expect(timedOut.ok).toBe(false)
	expect(timedOut.text).toContain("waiting timed out")
	expect(getToolJobStore().get(job.id)?.status).toBe("running")
	const waiting = dispatchToolJob(input("tool_job_wait", { job_id: job.id, timeout_seconds: "1e100" }))
	finish!()
	expect(await waiting).toEqual(imageResult(job.id))
	expect(physical.image).toHaveBeenCalledOnce()
})

it("cancels through the existing owner and returns the actual target cancellation outcome", async () => {
	physical.image.mockImplementation(
		(_job: ToolJob, signal: AbortSignal) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener(
					"abort",
					() => {
						const reason: unknown = signal.reason
						reject(reason instanceof Error ? reason : new Error(String(reason)))
					},
					{ once: true },
				)
			}),
	)
	const job = await enqueueToolJob(input("image_render", imageRenderArgs()))
	await vi.waitFor(() => expect(physical.image).toHaveBeenCalledOnce(), { timeout: 5000 })
	const result = await dispatchToolJob(input("tool_job_cancel", { job_id: job.id }))
	expect(result).toMatchObject({ ok: true, data: { job_id: job.id, status: "cancelled", result: { ok: false } } })
	expect((physical.image.mock.calls[0][1] as AbortSignal).aborted).toBe(true)
	expect(physical.image).toHaveBeenCalledOnce()
})

it("retains a job-wait reply across Core loss after the target has completed", async () => {
	const job = await target()
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	let paused = false
	interceptTestCoreEffect(async (request) => {
		const pending = (request.args as { pending?: Record<string, unknown> } | undefined)?.pending
		if (!paused && pending?.stage === "job-control-result") {
			paused = true
			await held
		}
	})
	const waiting = dispatchToolJob(input("tool_job_wait", { job_id: job.id }))
	try {
		finish!()
		await vi.waitFor(() => expect(paused).toBe(true), { timeout: 5000 })
		await restartTestCoreOwner()
		release()
		expect(await waiting).toEqual(imageResult(job.id))
		expect(physical.image).toHaveBeenCalledOnce()
	} finally {
		release()
	}
}, 15000)

it("keeps a large model-facing wait result readable in the existing conversation file", async () => {
	const sessionId = "job-control-result-chat"
	fixtureSession(chatStore(), sessionId)
	const messageId = fixtureMessage(chatStore(), sessionId, "assistant", JSON.stringify({ parts: [] }), 1)
	const original = { ok: true, text: "🐾".repeat(2200), data: { values: [0, false, "literal"] } }

	const store = getToolJobStore()
	const job = store.create(input("fixture", {}))
	store.claim(job.id)
	store.finish(job.id, "succeeded", original)
	const control = input("tool_job_wait", { job_id: job.id })
	const waiting = dispatchToolJob({
		...control,
		owner: { ...control.owner, sessionId, messageId },
		toolContext: {
			profile: "playbooks",
			modelFacing: true,
			sessionId,
			messageId,
			invocationId: "large-control-result",
		},
	})

	const projected = await waiting
	expect(projected.ok).toBe(true)
	expect(projected.data?.output_omitted).toBe(true)
	expect(typeof projected.resultId).toBe("string")
	const saved = await readStoredToolResult(projected.resultId!, sessionId)
	expect(JSON.parse(saved.text)).toEqual(original)
	expect(physical.image).not.toHaveBeenCalled()
})
