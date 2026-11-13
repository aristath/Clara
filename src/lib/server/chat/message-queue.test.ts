import { writeFileSync } from "node:fs"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { textContent } from "../../../../apps/clara-ui/src/browser/index.js"
import { loadDeviceSettings, saveDeviceSettings } from "../core/settings-unit.test-support"
import { currentUserId, runWithUserContext } from "../core/users"
import { domainQueryAsync } from "../core/domain-client"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { chatStore, FileChatStore } from "./file-store"
import {
	fixtureAllRows,
	fixtureMessage,
	fixtureRunRecord,
	fixtureSession,
	fixtureSessionChange,
	resetTestChatFiles,
} from "./file-test-support"
import { queuedRecords, updateQueueRecord } from "./queue-store"
import { recoverFileChats } from "./recovery"
import { allChatRunRecords } from "../observability/chat-run-history"
import {
	abortChatRun,
	createPersistentChatRun,
	drainSteeringQueue,
	emitRunSteer,
	finishRun,
	getChatRun,
	runningChatSessionIds,
	type ChatRun,
} from "./run-state"
import { lockSession, makeSessionPublic, markSessionPrivate, unlockSession } from "./privacy"
import { completeNativeModel, nativeChatModel } from "./native-model-test-support"
import * as queue from "./message-queue"
import { restartTestCoreOwner } from "../../../server/test-core-owner"

let model: Awaited<ReturnType<typeof nativeChatModel>>
let requestNamespace = 0

async function waitNative(run: ChatRun) {
	const reply = await domainQueryAsync({ domain: "chat-execution", command: "wait", user: run.userId, id: run.id })
	if (reply.error) throw new Error(reply.error)
	await vi.waitFor(() =>
		expect(
			queuedRecords(run.sessionId ?? undefined).some((row) => row.run_id === run.id && row.status === "running"),
		).toBe(false),
	)
}
beforeEach(async () => {
	await queue.stopChatMessageQueue()
	resetTestChatFiles(chatStore())
	requestNamespace++
	model = await nativeChatModel()
	for (const id of ["a", "b"]) fixtureSession(chatStore(), id, id, 1, 1, null)
})
afterEach(async () => {
	await queue.stopChatMessageQueue()
	for (const session of runningChatSessionIds()) {
		const run = getChatRun(null, session)
		if (run) {
			await abortChatRun(run)
			await waitNative(run)
		}
	}
	await model?.close()
})
async function enqueue(text: string, requestId = text, sessionId = "a") {
	return await queue.queueChatMessage({
		requestId: requestNamespace + ":" + requestId,
		sessionId,
		content: textContent(text),
	})
}
function requestsFor(session: string) {
	return model.inputs.flatMap((input, index) => {
		const text = input.messages
			.flatMap((message) => (typeof message.content === "string" ? [message.content] : []))
			.join("\n")
		return text.includes('"session_id":"' + session + '"') ? [{ response: model.requests[index], input }] : []
	})
}
async function requestFor(session = "a", occurrence = 0) {
	await vi.waitFor(() => expect(requestsFor(session).length).toBeGreaterThan(occurrence), { timeout: 5000 })
	return requestsFor(session)[occurrence]
}
function activeRun(session = "a") {
	const run = getChatRun(null, session)
	if (run?.status !== "running") throw new Error("Native run for " + session + " is not active")
	return run
}
async function finish(session = "a", status: "done" | "error" | "cancelled" = "done", occurrence = 0) {
	const request = await requestFor(session, occurrence)
	const run = activeRun(session)
	if (status === "cancelled") await abortChatRun(run)
	else if (status === "error") request.response.end('data: {"error":{"message":"Model unavailable"}}\n\n')
	else completeNativeModel(request.response)
	await waitNative(run)
	return run
}

it("acknowledges a retried steer only once even after the run finishes", async () => {
	const run = await createPersistentChatRun("a", "active")
	const input = { requestId: "steer", sessionId: "a", content: textContent("New direction") }
	try {
		const messageId = await queue.trySteerChatMessage(input)
		expect(messageId).toEqual(expect.any(Number))
		expect(run.steeringQueue).toEqual([
			{ messageId, createdAt: chatStore().findMessage(messageId!)!.message.created_at, content: input.content },
		])
		await finishRun(run, "done")
		expect(await queue.trySteerChatMessage(input)).toBe(messageId)
		expect(await queue.listQueuedChatMessages("a")).toEqual([])
		expect(fixtureAllRows(chatStore())).toHaveLength(1)
		await expect(queue.trySteerChatMessage({ ...input, content: textContent("Different") })).rejects.toThrow(
			/different message/,
		)
	} finally {
		await finishRun(run, "cancelled")
	}
})
it("leaves no receipt when there is no active run, allowing ordinary queue fallback", async () => {
	const input = { requestId: "idle", sessionId: "a", content: textContent("Next") }
	expect(await queue.trySteerChatMessage(input)).toBeNull()
	expect(await queue.listQueuedChatMessages("a")).toEqual([])
	expect((await queue.queueChatMessage(input)).status).toBe("queued")
})
it("stores acknowledged messages durably with idempotency before any inference", async () => {
	const first = await enqueue("first")
	expect((await enqueue("first")).id).toBe(first.id)
	expect(await queue.listQueuedChatMessages("a")).toHaveLength(1)
	expect(fixtureAllRows(chatStore())).toHaveLength(0)
	expect(model.requests).toHaveLength(0)
	await expect(enqueue("different", "first")).rejects.toThrow(/different message/)
})
it("reports the actual native processing phase and stops exposing it after completion", async () => {
	await enqueue("phase visibility")
	expect((await queue.listQueuedChatMessages("a"))[0].phase).toBeNull()
	await queue.processChatMessageQueue()
	await requestFor()
	expect(activeRun().phase).toBe("responding")
	expect((await queue.listQueuedChatMessages("a"))[0].phase).toBe(activeRun().phase)
	await finish()
	expect(await queue.listQueuedChatMessages("a")).toEqual([])
})
it("processes messages in FIFO order with one run per conversation and allows another conversation concurrently", async () => {
	await enqueue("first")
	await enqueue("second")
	await enqueue("other", "other", "b")
	await queue.processChatMessageQueue()
	await Promise.all([requestFor("a"), requestFor("b")])
	expect((await queue.listQueuedChatMessages("a")).map((row) => row.status)).toEqual(["running", "queued"])
	expect(model.requests).toHaveLength(2)
	await finish("a")
	expect(JSON.stringify((await requestFor("a", 1)).input.messages)).toContain("second")
	expect(model.requests).toHaveLength(3)
	expect(await queue.listQueuedChatMessages("a")).toHaveLength(1)
	expect(activeRun("b").status).toBe("running")
})
it("recovers queued work from saved files after owner restart without a browser", async () => {
	await enqueue("saved before restart")
	await queue.stopChatMessageQueue()
	await restartTestCoreOwner()
	await queue.processChatMessageQueue()
	expect(JSON.stringify((await requestFor()).input.messages)).toContain("saved before restart")
	expect(model.requests).toHaveLength(1)
})
it("recovers an accepted registration after actual Go loss before its first retained live observation", async () => {
	const native = await import("../../../server/native-observation-test-support")
	const original = native.nativeObservation
	let lostRunId: string | undefined
	let restarting: ReturnType<typeof restartTestCoreOwner> | undefined
	const retention = vi.spyOn(native, "nativeObservation").mockImplementation((args) => {
		const run = (args as { liveRun?: { id: string; sessionId: string; status: string } } | undefined)?.liveRun
		if (!restarting && run?.sessionId === "a" && run.status === "running") {
			expect(model.requests).toHaveLength(0)
			lostRunId = run.id
			restarting = restartTestCoreOwner("SIGKILL")
			throw new Error("Go disappeared before the registration observation was retained")
		}
		return original(args)
	})
	try {
		const receipt = await enqueue("accepted across registration loss")
		const admitted = queue.processChatMessageQueue()
		await vi.waitFor(() => expect(restarting).toBeDefined())
		const replacement = await restarting!
		expect(replacement.after).not.toBe(replacement.before)
		await admitted
		expect(JSON.stringify((await requestFor()).input.messages)).toContain("accepted across registration loss")
		await finish("a")
		expect(model.requests).toHaveLength(1)
		expect(queuedRecords("a").find((row) => row.id === receipt.id)).toMatchObject({ status: "done" })
		expect(allChatRunRecords().find((row) => row.id === lostRunId)?.status).toBe("interrupted")
		expect(fixtureAllRows(chatStore()).filter((row) => row.role === "user")).toHaveLength(1)
	} finally {
		retention.mockRestore()
	}
}, 15000)
it("recovers interrupted work using the same transcript row instead of appending the user message twice", async () => {
	const item = await enqueue("interrupted")
	const messageId = fixtureMessage(chatStore(), "a", "user", JSON.stringify(textContent("interrupted")), 1)
	updateQueueRecord(item.id, { status: "running", message_id: messageId, run_id: "lost-run" })
	await queue.processChatMessageQueue()
	await requestFor()
	expect(fixtureAllRows(chatStore()).filter((row) => row.role === "user")).toHaveLength(1)
	expect((await queue.listQueuedChatMessages("a"))[0].messageId).toBe(messageId)
})
it("recognizes a completed run after a crash between run completion and queue bookkeeping", async () => {
	const item = await enqueue("already done")
	fixtureRunRecord(chatStore(), "finished", "title", "a", "done", 1, 1)
	updateQueueRecord(item.id, { status: "running", run_id: "finished" })
	await queue.processChatMessageQueue()
	expect(model.requests).toHaveLength(0)
	expect(await queue.listQueuedChatMessages("a")).toEqual([])
})
it("retains messages while locked, archived, or an existing run is busy, then dispatches after it becomes possible", async () => {
	await enqueue("wait")
	expect(markSessionPrivate("a", "fixture-secret")).toBe(true)
	lockSession("a")
	await queue.processChatMessageQueue()
	expect(model.requests).toHaveLength(0)
	await queue.stopChatMessageQueue()
	expect(unlockSession("a", "fixture-secret")).toBe("ok")
	expect(makeSessionPublic("a")).toBe(true)
	fixtureSessionChange(chatStore(), "a", { archived_at: 1000, updated_at: 1000 })
	await queue.processChatMessageQueue()
	expect(model.requests).toHaveLength(0)
	await queue.stopChatMessageQueue()
	fixtureSessionChange(chatStore(), "a", { archived_at: null, updated_at: 1 })
	const busy = await createPersistentChatRun("a", "existing-busy-run")
	await queue.processChatMessageQueue()
	expect(model.requests).toHaveLength(0)
	await finishRun(busy, "done")
	await queue.processChatMessageQueue()
	await requestFor()
	expect(model.requests).toHaveLength(1)
})
it("keeps failures retryable and does not let later messages overtake a failed head", async () => {
	await enqueue("first")
	await enqueue("second")
	await queue.processChatMessageQueue()
	await finish("a", "error")
	expect(model.requests).toHaveLength(1)
	const first = (await queue.listQueuedChatMessages("a"))[0]
	expect(first.status).toBe("failed")
	expect(queue.retryQueuedChatMessage(first.id, "b")).toBe(false)
	expect(queue.retryQueuedChatMessage(first.id, "a")).toBe(true)
	await queue.processChatMessageQueue()
	await requestFor("a", 1)
	expect(model.requests).toHaveLength(2)
	expect(fixtureAllRows(chatStore()).filter((row) => row.role === "user")).toHaveLength(1)
})
it("preserves accepted actions across repeated failed-run retries, including actions added by a resumed run", async () => {
	const item = await enqueue("perform the actions")
	await queue.processChatMessageQueue()
	const store = getToolJobStore()
	const ids: string[] = []
	for (let attempt = 0; attempt < 3; attempt++) {
		await requestFor("a", attempt)
		const job = store.create({
			name: "write_file",
			args: { action: attempt },
			callId: "action-" + attempt,
			owner: { userId: currentUserId(), sessionId: "a", runId: activeRun().id, workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		store.finish(job.id, "succeeded", { ok: true, text: "Completed", data: { large: "x".repeat(2000000) } })
		ids.push(job.id)
		await finish("a", "error", attempt)
		expect(queue.retryQueuedChatMessage(item.id, "a")).toBe(true)
		await queue.processChatMessageQueue()
		await requestFor("a", attempt + 1)
		expect(JSON.parse(queuedRecords("a").find((row) => row.id === item.id)!.options)).toMatchObject({
			resumeJobIds: ids,
		})
	}
	expect(fixtureAllRows(chatStore()).filter((row) => row.role === "user")).toHaveLength(1)
}, 30000)
it("waits for accepted wait jobs even when the user retries an ordinary failed run", async () => {
	const item = await enqueue("wait for the action")
	await queue.processChatMessageQueue()
	await requestFor()
	const store = getToolJobStore()
	const job = store.create({
		name: "action",
		args: {},
		callId: "pending",
		owner: { userId: currentUserId(), sessionId: "a", runId: activeRun().id, workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	await finish("a", "error")
	expect(queue.retryQueuedChatMessage(item.id, "a")).toBe(true)
	await queue.processChatMessageQueue()
	expect(model.requests).toHaveLength(1)
	store.finish(job.id, "unknown", { ok: false, text: "Inspect target before another action" })
	await queue.processChatMessageQueue()
	expect(JSON.stringify((await requestFor("a", 1)).input.messages)).toContain("Inspect target before another action")
	expect(JSON.parse(queuedRecords("a").find((row) => row.id === item.id)!.options)).toMatchObject({
		resumeJobIds: [job.id],
	})
})
it("runs dispatch under the requesting user's context", async () => {
	await runWithUserContext("user-1", async () => {
		await enqueue("owned")
		await queue.processChatMessageQueue()
		await requestFor()
		expect(activeRun().userId).toBe("user-1")
		expect(currentUserId()).toBe("user-1")
	})
	expect(model.requests).toHaveLength(1)
})
it("treats intentional cancellation as finished so later queued messages can run", async () => {
	await enqueue("cancel this")
	await enqueue("next")
	await queue.processChatMessageQueue()
	await finish("a", "cancelled")
	expect(JSON.stringify((await requestFor("a", 1)).input.messages)).toContain("next")
	expect(model.requests).toHaveLength(2)
})
it("recovers the durable file queue after a cold store and worker restart", async () => {
	recoverFileChats(chatStore())
	const item = await enqueue("restart recovery")
	const id = fixtureMessage(chatStore(), "a", "user", JSON.stringify(textContent("restart recovery")), 1)
	fixtureRunRecord(chatStore(), "interrupted", "test", "a", "running", 1, 1)
	updateQueueRecord(item.id, { status: "running", message_id: id, run_id: "interrupted" })
	await restartTestCoreOwner()
	recoverFileChats(new FileChatStore(chatStore().directory, chatStore().userId))
	expect(allChatRunRecords().find((row) => row.id === "interrupted")?.status).toBe("interrupted")
	await queue.processChatMessageQueue()
	await requestFor()
	expect(model.requests).toHaveLength(1)
	expect(fixtureAllRows(chatStore()).filter((row) => row.role === "user")).toHaveLength(1)
})
it("waits for interrupted durable wait jobs and resumes from their result without replaying the user request", async () => {
	const item = await enqueue("send the email")
	const messageId = fixtureMessage(chatStore(), "a", "user", JSON.stringify(textContent("send the email")), 1)
	fixtureRunRecord(chatStore(), "origin", "Origin", "a", "interrupted", 1, 1)
	updateQueueRecord(item.id, { status: "running", message_id: messageId, run_id: "origin" })
	const store = getToolJobStore()
	const job = store.create({
		name: "mcp__sentinel__task_runs_enqueue",
		args: { recipient: "example" },
		callId: "send",
		owner: { userId: currentUserId(), sessionId: "a", runId: "origin", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	store.claim(job.id)
	store.pending(job.id, [{ kind: "sentinel_run", id: "process" }], { ok: true, text: "Running" })
	await queue.processChatMessageQueue()
	expect(model.requests).toHaveLength(0)
	expect((await queue.listQueuedChatMessages("a"))[0].status).toBe("running")
	store.finish(job.id, "succeeded", { ok: true, text: "Email sent" })
	await queue.processChatMessageQueue()
	expect(JSON.stringify((await requestFor()).input.messages)).toContain("Email sent")
	expect(model.requests).toHaveLength(1)
	expect(store.list()).toHaveLength(1)
	expect(fixtureAllRows(chatStore()).filter((row) => row.role === "user")).toHaveLength(1)
})
it("retains the recovery checkpoint if the resumed run is itself interrupted", async () => {
	const item = await enqueue("already accepted")
	const store = getToolJobStore()
	const job = store.create({
		name: "action",
		args: {},
		callId: "accepted",
		owner: { userId: currentUserId(), sessionId: "a", runId: "older", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	updateQueueRecord(item.id, {
		status: "running",
		run_id: "resumed",
		options: JSON.stringify({ resumeJobIds: [job.id] }),
	})
	await queue.processChatMessageQueue()
	expect(model.requests).toHaveLength(0)
	expect(JSON.parse(queuedRecords("a").find((row) => row.id === item.id)!.options)).toMatchObject({
		resumeJobIds: [job.id],
	})
	store.finish(job.id, "succeeded", { ok: true, text: "Recovered result" })
	await queue.processChatMessageQueue()
	expect(JSON.stringify((await requestFor()).input.messages)).toContain("Recovered result")
	expect(store.get(job.id)?.status).toBe("succeeded")
})
it("reports active work even when no user queue receipt is visible", async () => {
	const run = await createPersistentChatRun("a", "background-turn")
	try {
		expect(await queue.getChatQueueState("a")).toEqual({
			historyRevision: expect.any(String) as unknown,
			messages: [],
			run: { id: run.id, assistantMessageId: run.assistantMessageId, phase: "preparing" },
			pendingSteerIds: [],
		})
	} finally {
		await finishRun(run, "done")
	}
})
it("retains pending steering until its delivery event and then clears it", async () => {
	const run = await createPersistentChatRun("a", "pending-steering")
	try {
		const messageId = await queue.trySteerChatMessage({
			requestId: "pending-steer",
			sessionId: "a",
			content: textContent("new instruction"),
		})
		expect(messageId).not.toBeNull()
		expect((await queue.getChatQueueState("a")).pendingSteerIds).toEqual([messageId])
		await drainSteeringQueue(run)
		expect((await queue.getChatQueueState("a")).pendingSteerIds).toEqual([messageId])
		await emitRunSteer(run, [messageId!], run.assistantMessageId)
		expect((await queue.getChatQueueState("a")).pendingSteerIds).toEqual([])
		await finishRun(run, "done")
		expect((await queue.getChatQueueState("a")).run).toBeNull()
	} finally {
		await finishRun(run, "cancelled")
	}
})
it("never dispatches discarded history after a crash before queue receipt cleanup", async () => {
	const old = await enqueue("Old instruction", "discarded-receipt")
	chatStore().update("a", (chat) => {
		chat.metadata.meta.history_queue_cutoff = old.id
	})
	expect(await queue.listQueuedChatMessages("a")).toEqual([])
	await queue.processChatMessageQueue()
	expect(model.requests).toHaveLength(0)
	expect(queuedRecords().find((row) => row.id === old.id)).toMatchObject({ status: "done" })
	await queue.stopChatMessageQueue()
	expect((await enqueue("Old instruction", "discarded-receipt")).status).toBe("done")
	await enqueue("New instruction", "new-after-edit")
	await queue.processChatMessageQueue()
	expect(JSON.stringify((await requestFor()).input.messages)).toContain("New instruction")
	expect(model.requests).toHaveLength(1)
})
it("dispatches a healthy conversation when an unrelated transcript needs repair", async () => {
	await enqueue("Healthy request", "healthy-receipt", "b")
	writeFileSync(chatStore().path("a"), "damaged transcript")
	await queue.processChatMessageQueue()
	expect(JSON.stringify((await requestFor("b")).input.messages)).toContain("Healthy request")
	expect(model.requests).toHaveLength(1)
	expect(requestsFor("a")).toHaveLength(0)
})
it("keeps private continuations queued while disabled while foreground chat continues", async () => {
	chatStore().update("b", (chat) => {
		chat.metadata.meta.system = {
			kind: "worker",
			jobId: "private-worker",
			profile: "inner_thought",
			ownerUserId: currentUserId(),
		}
	})
	saveDeviceSettings({ ...loadDeviceSettings(), subconsciousEnabled: false })
	const privateMessage = await enqueue("private work", "private-work", "b")
	await enqueue("foreground work", "foreground-work", "a")
	await queue.processChatMessageQueue()
	await requestFor("a")
	expect(model.requests).toHaveLength(1)
	expect((await queue.listQueuedChatMessages("b")).find((row) => row.id === privateMessage.id)?.status).toBe("queued")
	saveDeviceSettings({ ...loadDeviceSettings(), subconsciousEnabled: true })
	await queue.processChatMessageQueue()
	await requestFor("b")
	expect(model.requests).toHaveLength(2)
})
it("publishes the finalized queued input once before completing its model turn", async () => {
	await enqueue("Native append")
	expect(chatStore().messages("a")).toHaveLength(0)
	await queue.processChatMessageQueue()
	await requestFor()
	const input = chatStore()
		.messages("a")
		.filter((message) => message.role === "user")
	expect(input).toHaveLength(1)
	expect(input[0].state).toBe("final")
	expect(input[0].content).toEqual(textContent("Native append"))
	await queue.processChatMessageQueue()
	expect(
		chatStore()
			.messages("a")
			.filter((message) => message.role === "user"),
	).toEqual(input)
	expect(model.requests).toHaveLength(1)
})
