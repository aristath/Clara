import { startTestPhoneDisplay } from "./native-display-test-support"
import { nativeImageRenderArgs, imageResult } from "./native-image-test-support"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "$lib/server/core/paths"
import { beforeAll, afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { dispatchToolJob, enqueueToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession, fixtureMessage } from "$lib/server/chat/file-test-support"
import { readStoredToolResult } from "$lib/server/chat/tool-result-test-support"
import { interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

let finish: (() => void) | undefined
beforeEach(() => {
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
async function target() {
	const marker = join(CLARA_DIR, `job-control-${randomUUID()}`),
		gate = marker + ".continue"
	finish = () => writeFileSync(gate, "continue")
	const job = await enqueueToolJob(input("image_render", nativeImageRenderArgs(marker, gate)))
	await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5000 })
	return { ...job, marker }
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
	expect(readFileSync(job.marker, "utf8")).toBe("x")
})

it("cancels through the existing owner and returns the actual target cancellation outcome", async () => {
	const marker = join(CLARA_DIR, `cancel-control-${randomUUID()}`),
		gate = marker + ".continue"
	const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
	const script = `trap ${quote(`printf cancelled > ${quote(marker + ".cancelled")}; exit 0`)} TERM
printf x >> ${quote(marker)}
while [ ! -f ${quote(gate)} ]; do /bin/sleep 0.01; done`
	finish = () => writeFileSync(gate, "continue")
	const job = await enqueueToolJob(input("run_shell", { command: `exec /bin/sh -c ${quote(script)}`, cwd: "/tmp" }))
	await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5000 })
	const result = await dispatchToolJob(input("tool_job_cancel", { job_id: job.id }))
	expect(result).toMatchObject({ ok: true, data: { job_id: job.id, status: "cancelled", result: { ok: false } } })
	expect(readFileSync(marker + ".cancelled", "utf8")).toBe("cancelled")
	expect(readFileSync(marker, "utf8")).toBe("x")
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
		expect(readFileSync(job.marker, "utf8")).toBe("x")
	} finally {
		release()
	}
}, 15000)

it("keeps a large model-facing wait result readable in the existing conversation file", async () => {
	const sessionId = "job-control-result-chat"
	fixtureSession(chatStore(), sessionId)
	const messageId = fixtureMessage(chatStore(), sessionId, "assistant", JSON.stringify({ parts: [] }), 1)
	const original = { ok: true, text: "🐾".repeat(2200), data: { values: [0, false, "literal"] } }
	const imagesBefore = getToolJobStore()
		.listMetadata()
		.filter((job) => job.name === "image_render")
		.map((job) => job.id)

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
	expect(
		getToolJobStore()
			.listMetadata()
			.filter((job) => job.name === "image_render")
			.map((job) => job.id)
			.filter((id) => !imagesBefore.includes(id)),
	).toEqual([])
})

let phone: Awaited<ReturnType<typeof startTestPhoneDisplay>>
beforeAll(async () => {
	phone = await startTestPhoneDisplay({ online: true, mode: "media" })
})
afterAll(async () => {
	await phone?.close()
})
