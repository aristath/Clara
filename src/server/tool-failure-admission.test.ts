import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureMessage, fixtureSession } from "$lib/server/chat/file-test-support"
import {
	abortChatRun,
	createEphemeralChatRun,
	createPersistentChatRun,
	finishRun,
	getChatRun,
	type ChatRun,
} from "$lib/server/chat/run-state"
import {
	acknowledgeToolJobFailures,
	dispatchToolFailures,
	hasToolJobFailures,
	takeToolJobFailures,
} from "$lib/server/chat/tool-job-failures"
import { CLARA_DIR } from "$lib/server/core/paths"
import { currentUserId, runWithUserContext } from "$lib/server/core/users"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { domainQueryAsync } from "$lib/server/core/domain-client"
import { getChatRunRecord } from "$lib/server/observability/chat-run-history"
import { enableTestCoreEffects, restartTestCoreOwner } from "./test-core-owner"

const control = vi.hoisted(() => ({ beforeLaunch: vi.fn(), execute: vi.fn() }))
vi.mock("$lib/server/chat/execution", () => ({ executeChatRun: control.execute }))
vi.mock("./job-context", async (original) => {
	const actual = await original<typeof import("./job-context")>()
	return {
		...actual,
		jobContextEffect: async (args: Record<string, unknown>) => {
			// Pause after Go has planned the continuation, before the actual
			// dispatcher asks Go to allocate its run and assistant message.
			if (args.command === "continue") await control.beforeLaunch(args.plans)
			return await actual.jobContextEffect(args)
		},
	}
})

const runs: ChatRun[] = []
let observed: Awaited<ReturnType<typeof takeToolJobFailures>> | undefined
beforeEach(() => {
	control.beforeLaunch.mockReset().mockResolvedValue(undefined)
	control.execute.mockReset().mockImplementation(async (run: ChatRun, body: { toolFailureIds?: number[] }) => {
		runs.push(run)
		observed = await takeToolJobFailures(run, body.toolFailureIds)
		acknowledgeToolJobFailures(observed.ids, run.id)
		await finishRun(run, "done")
	})
	observed = undefined
})
afterEach(async () => {
	for (const run of runs.splice(0)) {
		if (run.status === "running") await runWithUserContext(run.userId, () => finishRun(run, "cancelled"))
		await run.completion
	}
})

async function fixture() {
	await enableTestCoreEffects(CLARA_DIR)
	const files = chatStore()
	fixtureSession(files, "parent", "Parent")
	fixtureSession(files, "worker", "Worker")
	const messageId = fixtureMessage(files, "parent", "assistant", "Accepted work")
	const origin = await createPersistentChatRun("worker")
	runs.push(origin)
	const jobs = getToolJobStore()
	const create = (callId: string, runId: string, text: string) => {
		const job = jobs.create({
			name: "fixture",
			callId,
			args: {},
			owner: { userId: currentUserId(), sessionId: "parent", messageId, runId, workspace: CLARA_DIR },
			resources: [],
			dependencies: [],
		})
		jobs.finish(job.id, "failed", { ok: false, text })
		return job
	}
	const job = create("accepted", origin.id, "Original accepted failure")
	return { files, jobs, origin, job, create }
}

it.each(["cancelled", "acknowledged"])(
	"does not allocate a run or invoke a model when planned work becomes %s",
	async (change) => {
		await runWithUserContext(`failure-admission-${change}`, async () => {
			const { files, jobs, origin, job } = await fixture()
			// The deliberate ACK changes the embedded job, not the transcript.
			const transcript = () => files.messages("parent").map((message) => ({ ...message, actions: undefined }))
			const before = transcript()
			control.beforeLaunch.mockImplementationOnce(async (plans: { toolFailureIds: number[] }[]) => {
				expect(plans).toHaveLength(1)
				expect(plans[0].toolFailureIds).toEqual(jobs.failures("parent").map((event) => event.id))
				if (change === "cancelled") {
					await abortChatRun(origin)
					await finishRun(origin, "cancelled")
				} else {
					const selected = jobs.claimFailures("parent", "retiring", plans[0].toolFailureIds)
					jobs.ackFailures(
						selected.map((event) => event.id),
						"retiring",
					)
				}
			})
			await dispatchToolFailures()
			expect(control.beforeLaunch).toHaveBeenCalledOnce()
			expect(control.execute).not.toHaveBeenCalled()
			expect(transcript()).toEqual(before)
			expect(jobs.getResult(job.id)?.text).toBe("Original accepted failure")
		})
	},
)

it("continues eligible sibling events after a planned origin is cancelled", async () => {
	await runWithUserContext("failure-admission-sibling", async () => {
		const { files, jobs, origin, job, create } = await fixture()
		const healthy = create("healthy", "absent-healthy-origin", "Healthy accepted failure")
		control.beforeLaunch.mockImplementationOnce(async (plans: { toolFailureIds: number[] }[]) => {
			expect(plans).toHaveLength(1)
			expect(plans[0].toolFailureIds).toHaveLength(2)
			await abortChatRun(origin)
			await finishRun(origin, "cancelled")
		})
		await dispatchToolFailures()
		expect(control.execute).toHaveBeenCalledOnce()
		await (control.execute.mock.calls[0][0] as ChatRun).completion
		expect(observed?.ids).toHaveLength(1)
		expect(observed?.messages[0].content).toContain("Healthy accepted failure")
		expect(observed?.messages[0].content).not.toContain("Original accepted failure")
		expect(jobs.failures("parent")).toEqual([])
		expect(files.messages("parent")).toHaveLength(1)
		expect(jobs.getResult(job.id)?.text).toBe("Original accepted failure")
		expect(jobs.getResult(healthy.id)?.text).toBe("Healthy accepted failure")
	})
})

it("keeps an expired ephemeral cancellation through actual Core replacement", async () => {
	await runWithUserContext("failure-admission-expired-ephemeral", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const files = chatStore()
		fixtureSession(files, "parent", "Parent")
		const messageId = fixtureMessage(files, "parent", "assistant", "Accepted work")
		const origin = await createEphemeralChatRun()
		runs.push(origin)
		await finishRun(origin, "cancelled")
		await domainQueryAsync({ domain: "live-runs", request: { command: "cleanup", now: Date.now() + 600001 } })
		expect(getChatRun(origin.id, null)).toBeNull()
		expect(getChatRunRecord(origin.id, true)?.status).toBe("cancelled")
		const jobs = getToolJobStore()
		const job = jobs.create({
			name: "fixture",
			callId: "accepted-ephemeral",
			args: {},
			owner: { userId: currentUserId(), sessionId: "parent", messageId, runId: origin.id, workspace: CLARA_DIR },
			resources: [],
			dependencies: [],
		})
		jobs.finish(job.id, "failed", { ok: false, text: "Accepted ephemeral output" })
		const replacement = await restartTestCoreOwner()
		expect(replacement.after).toBeDefined()
		expect(replacement.after).not.toBe(replacement.before)
		expect(await hasToolJobFailures("parent")).toBe(false)
		await dispatchToolFailures()
		expect(control.execute).not.toHaveBeenCalled()
		expect(getChatRunRecord(origin.id, true)?.status).toBe("cancelled")
		expect(jobs.getResult(job.id)?.text).toBe("Accepted ephemeral output")
	})
})
