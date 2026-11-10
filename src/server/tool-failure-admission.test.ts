import { afterEach, expect, it, vi } from "vitest"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureMessage, fixtureSession } from "$lib/server/chat/file-test-support"
import { createEphemeralChatRun, finishRun, getChatRun } from "$lib/server/chat/run-state"
import { dispatchToolFailures, hasToolJobFailures } from "$lib/server/chat/tool-job-failures"
import { completeNativeModel, nativeChatModel } from "$lib/server/chat/native-model-test-support"
import { stopChatMessageQueue } from "$lib/server/chat/message-queue"
import { CLARA_DIR } from "$lib/server/core/paths"
import { currentUserId, runWithUserContext } from "$lib/server/core/users"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { domainQueryAsync } from "$lib/server/core/domain-client"
import { getChatRunRecord } from "$lib/server/observability/chat-run-history"
import { restartTestCoreOwner } from "./test-core-owner"

let model: Awaited<ReturnType<typeof nativeChatModel>> | undefined
afterEach(async () => {
	await model?.close()
	model = undefined
})

function acceptedFailure(runId: string, text: string) {
	const files = chatStore()
	fixtureSession(files, "parent", "Parent")
	const messageId = fixtureMessage(files, "parent", "assistant", "Accepted work")
	const jobs = getToolJobStore()
	const job = jobs.create({
		name: "fixture",
		callId: "accepted",
		args: {},
		owner: { userId: currentUserId(), sessionId: "parent", messageId, runId, workspace: CLARA_DIR },
		resources: [],
		dependencies: [],
	})
	jobs.finish(job.id, "failed", { ok: false, text })
	return { files, jobs, job }
}

it("dispatches accepted failures through the actual native model and acknowledges them after consumption", async () => {
	await runWithUserContext("failure-native-dispatch", async () => {
		await stopChatMessageQueue()
		model = await nativeChatModel()
		const { files, jobs, job } = acceptedFailure("absent-origin", "Original accepted failure")
		await dispatchToolFailures()
		await vi.waitFor(() => expect(model!.requests).toHaveLength(1))
		expect(JSON.stringify(model.inputs[0].messages)).toContain("Original accepted failure")
		const run = getChatRun(null, "parent")!
		expect(run.status).toBe("running")
		completeNativeModel(model.requests[0], "Recovered answer.")
		const reply = await domainQueryAsync({ domain: "chat-execution", command: "wait", id: run.id })
		expect(reply.error).toBeUndefined()
		await vi.waitFor(() => expect(run.status).toBe("done"))
		expect(jobs.failures("parent")).toEqual([])
		expect(jobs.getResult(job.id)?.text).toBe("Original accepted failure")
		expect(files.messages("parent").filter((message) => message.role === "user")).toEqual([])
		expect(model.requests).toHaveLength(1)
	})
})

it("keeps an expired ephemeral cancellation through actual Core replacement without invoking a model", async () => {
	await runWithUserContext("failure-admission-expired-ephemeral", async () => {
		await stopChatMessageQueue()
		model = await nativeChatModel()
		const origin = await createEphemeralChatRun()
		await finishRun(origin, "cancelled")
		await domainQueryAsync({ domain: "live-runs", request: { command: "cleanup", now: Date.now() + 600001 } })
		expect(getChatRun(origin.id, null)).toBeNull()
		expect(getChatRunRecord(origin.id, true)?.status).toBe("cancelled")
		const { jobs, job } = acceptedFailure(origin.id, "Accepted ephemeral output")
		const replacement = await restartTestCoreOwner()
		expect(replacement.after).toBeDefined()
		expect(replacement.after).not.toBe(replacement.before)
		expect(await hasToolJobFailures("parent")).toBe(false)
		await dispatchToolFailures()
		expect(model.requests).toHaveLength(0)
		expect(getChatRunRecord(origin.id, true)?.status).toBe("cancelled")
		expect(jobs.getResult(job.id)?.text).toBe("Accepted ephemeral output")
	})
})
