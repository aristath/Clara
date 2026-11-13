import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { domainQueryAsync } from "../core/domain-client"
import { nativeChatModel } from "./native-model-test-support"
import { seedContextImage } from "./media-context-test-support"
import { startPersistentChatRun } from "./runner"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { observeChatRun, recoverUnavailableChat } from "./live-test-support"
import { textContent, type ChatStreamEvent } from "../../../../apps/clara-ui/src/browser/index.js"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { runWithUserContext } from "../core/users"
import { recentActivity } from "../observability/activity"
import { pendingReadTokens, publicReplyToken } from "./read-state"
import { getChatRunRecord } from "../observability/chat-run-history"
import {
	createPersistentChatRun,
	createEphemeralChatRun,
	emitRunText,
	emitRunParts,
	finishRun,
	beginRunAttempt,
	retryRunAttempt,
	enqueueSteer,
	drainSteeringQueue,
	splitAssistantMessage,
	getChatRun,
	getSteerableChatRun,
	type ChatRun,
} from "./run-state"

let run: ChatRun | undefined
beforeEach(() => {
	run = undefined
	for (const chat of chatStore().list()) chatStore().delete(chat.metadata.id)
	fixtureSession(chatStore(), "chat")
})
afterEach(async () => {
	if (run?.status === "running") void (await finishRun(run, "cancelled"))
	vi.useRealTimers()
	vi.restoreAllMocks()
})
it("rolls back failed attempt text durably and on replay while preserving prior work and accepted actions", async () => {
	run = await createPersistentChatRun("chat")
	await emitRunText(run, "Earlier successful continuation.")
	const checkpoint = await beginRunAttempt(run)
	await emitRunText(run, "FAILED PROSE ".repeat(80))
	const call = { type: "tool_call" as const, id: "accepted", name: "generate_image", args: {} }
	const receipt = { type: "tool_result" as const, id: "accepted", name: "generate_image", result: "Image saved" }
	const image = { type: "image" as const, assetId: "accepted-image", filename: "image.png", mimeType: "image/png" }
	await emitRunParts(run, [call, receipt, image])
	await retryRunAttempt(run, checkpoint, 1)
	await emitRunText(run, "SECOND FAILED ATTEMPT")
	await retryRunAttempt(run, checkpoint, 2)
	const saved = chatStore().messages("chat", { includeStreaming: true })[0].content
	expect(saved.parts).toEqual([{ type: "text", text: "Earlier successful continuation." }, call, receipt, image])
	expect(run.assistantContent).toBe("Earlier successful continuation.")
	expect(
		run.streamEvents
			.filter((event) => event.type === "retry")
			.flatMap((event) => event.content.parts)
			.filter((part) => part.type === "tool_call"),
	).toEqual([call])
	expect(JSON.stringify(run.streamEvents)).not.toContain("FAILED")
	const replay = vi.fn()
	const observer = await observeChatRun(run, replay, checkpoint - 1)
	await observer.flush()
	expect(JSON.stringify(replay.mock.calls)).not.toContain("FAILED")
	await emitRunText(run, "Recovered response.")
	void (await finishRun(run, "done"))
	expect(JSON.stringify(chatStore().messages("chat"))).not.toContain("FAILED")
	expect(
		chatStore()
			.messages("chat")[0]
			.content.parts.filter((part) => part.type === "tool_call"),
	).toEqual([call])
})
it("commits tool results and attachments before broadcasting and retains them on cancellation", async () => {
	run = await createPersistentChatRun("chat")
	const result = { type: "tool_result" as const, id: "call", name: "generate_image", result: "Complete output" }
	const image = { type: "image" as const, assetId: "asset", filename: "panel.png", mimeType: "image/png" }
	const listener = vi.fn((event) => {
		if (!event) return
		expect(chatStore().messages("chat", { includeStreaming: true })[0].content.parts).toEqual([result, image])
	})
	const observer = await observeChatRun(run, listener)
	await emitRunParts(run, [result, image])
	void (await finishRun(run, "cancelled"))
	expect(chatStore().messages("chat")[0].content.parts).toEqual([result, image])
	expect(getChatRunRecord(run.id)?.status).toBe("cancelled")
	await observer.flush()
	expect(listener).toHaveBeenLastCalledWith(null, undefined)
})
it("retains accepted actions when a later rollback cannot save its replacement checkpoint", async () => {
	run = await createPersistentChatRun("chat")
	const checkpoint = await beginRunAttempt(run)
	const call = { type: "tool_call" as const, id: "accepted", name: "generate_image", args: {} }
	const receipt = { type: "tool_result" as const, id: "accepted", name: "generate_image", result: "Image saved" }
	await emitRunText(run, "FIRST FAILED ATTEMPT")
	await emitRunParts(run, [call, receipt])
	await retryRunAttempt(run, checkpoint, 1)
	await emitRunText(run, "SECOND FAILED ATTEMPT")
	await recoverUnavailableChat(
		run,
		() => retryRunAttempt(run!, checkpoint, 2),
		() => {
			expect(run!.toolParts).toEqual([call, receipt])
		},
	)
	void (await finishRun(run, "error", "disk write failed"))
	expect(chatStore().messages("chat")[0].content.parts).toEqual([call, receipt])
	expect(JSON.stringify(run.streamEvents)).not.toContain("FAILED")
})
it("batches text until a timer or lifecycle boundary, then replays exactly committed events", async () => {
	vi.useFakeTimers()
	run = await createPersistentChatRun("chat")
	await emitRunText(run, "one")
	await emitRunText(run, "two")
	expect(run.streamEvents).toEqual([])
	await expect
		.poll(() => chatStore().messages("chat", { includeStreaming: true })[0].content.parts)
		.toEqual([{ type: "text", text: "onetwo" }])
	expect(chatStore().messages("chat", { includeStreaming: true })[0].content.parts).toEqual([
		{ type: "text", text: "onetwo" },
	])
	const listener = vi.fn()
	const observer = await observeChatRun(run, listener, -1)
	await observer.flush()
	expect(listener).toHaveBeenCalledWith({ type: "text", text: "onetwo" }, 0)
	await emitRunText(run, "three")
	void (await finishRun(run, "done"))
	expect(chatStore().messages("chat")[0].content.parts).toEqual([{ type: "text", text: "onetwothree" }])
	await observer.flush()
})
it("does not publish an event when its file write fails, and retries pending text", async () => {
	run = await createPersistentChatRun("chat")
	const listener = vi.fn()
	const observer = await observeChatRun(run, listener)
	await recoverUnavailableChat(
		run,
		() => emitRunParts(run!, [{ type: "tool_result", id: "c", name: "inspect", result: "Saved" }]),
		() => {
			expect(listener).not.toHaveBeenCalled()
			expect(run!.streamEvents).toEqual([])
		},
	)
	await emitRunText(run, "retained text")
	void (await finishRun(run, "done"))
	expect(chatStore().messages("chat")[0].content.parts).toEqual([
		{ type: "tool_result", id: "c", name: "inspect", result: "Saved" },
		{ type: "text", text: "retained text" },
	])
	await observer.flush()
})
it("retains native foreground outcomes through process loss and storage repair without replaying effects", async () => {
	const { restartTestCoreOwner } = await import("../../../server/test-core-owner")
	const model = await nativeChatModel()
	const jobs = await import("../tools/jobs/service")
	jobs.startToolJobs()
	const path = join(CLARA_DIR, "accepted-once.txt")
	await seedContextImage("accepted-loss-image")
	chatStore().appendMessage("chat", "user", "Keep this work through a restart")
	chatStore().update("chat", (chat) => {
		chat.metadata.meta.advanced_tools_enabled = true
	})
	try {
		const started = await startPersistentChatRun({ sessionId: "chat", messages: [] }, "native-loss-run")
		run = started.run
		await vi.waitFor(() => expect(model.requests).toHaveLength(1))
		const call = (id: string, name: string, args: object) => ({
			index: 0,
			id,
			type: "function",
			function: { name, arguments: JSON.stringify(args) },
		})
		const sendCall = (index: number, tool: ReturnType<typeof call>, content = "") =>
			model.requests[index].end(
				`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content, tool_calls: [tool] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
			)
		sendCall(
			0,
			call("accepted-action", "write_file", { path, content: "Saved once\n", append: true }),
			"Accepted before replacement",
		)
		await vi.waitFor(() => expect(model.requests).toHaveLength(2), { timeout: 5000 })
		sendCall(1, call("accepted-image", "view_image", { asset_id: "accepted-loss-image" }))
		await vi.waitFor(() => expect(model.requests).toHaveLength(3), { timeout: 5000 })
		const outcomes = () =>
			chatStore()
				.messages("chat", { includeStreaming: true })
				.filter((message) => message.role === "assistant" && message.content.parts.length)
				.map((message) => message.content.parts)
		const accepted = structuredClone(outcomes())
		const parts = accepted.flat()
		expect(parts).toContainEqual({ type: "text", text: "Accepted before replacement" })
		expect(parts.filter((part) => part.type === "tool_result")).toHaveLength(2)
		expect(parts.filter((part) => part.type === "image")).toHaveLength(0)
		expect(JSON.stringify(model.inputs[2].messages)).toContain("data:image/png;base64,")
		expect(readFileSync(path, "utf8")).toBe("Saved once\n")
		const original = run
		await recoverUnavailableChat(
			original,
			async () => {
				const { before, after } = await restartTestCoreOwner()
				expect(after).not.toBe(before)
				const reply = await domainQueryAsync({
					domain: "chat-execution",
					command: "start",
					user: original.userId,
					id: original.id,
					body: { sessionId: "chat", messages: [] },
				})
				if (reply.error) throw new Error(reply.error)
				const completed = await domainQueryAsync({
					domain: "chat-execution",
					command: "wait",
					user: original.userId,
					id: original.id,
				})
				if (completed.error) throw new Error(completed.error)
			},
			() => {
				expect(original.status).toBe("running")
			},
		)
		expect(getChatRun(original.id, "chat")!.status).toBe("interrupted")
		await emitRunParts(original, [{ type: "tool_result", id: "late", name: "fixture", result: "Stale callback" }])
		expect(outcomes()).toEqual(accepted)
		expect(readFileSync(path, "utf8")).toBe("Saved once\n")
		expect(model.requests).toHaveLength(3)
		const first = vi.fn<(event: ChatStreamEvent | null) => void>()
		const observer = await observeChatRun(original, first)
		await observer.flush()
		const second = vi.fn<(event: ChatStreamEvent | null) => void>()
		const reconnected = await observeChatRun(original, second)
		await reconnected.flush()
		expect(second.mock.calls).toEqual(first.mock.calls)
		expect(first.mock.calls.filter(([event]) => event?.type === "tool_result")).toHaveLength(2)
		expect(first.mock.calls.filter(([event]) => event?.type === "image")).toHaveLength(0)
		expect(JSON.stringify(first.mock.calls)).not.toContain("Stale callback")
	} finally {
		if (run?.status === "running") {
			const { abortChatRun } = await import("./run-state")
			await abortChatRun(run)
			await domainQueryAsync({ domain: "chat-execution", command: "wait", user: run.userId, id: run.id })
		}
		await jobs.stopToolJobs()
		await model.close()
	}
}, 10000)

it("removes an empty assistant placeholder while recording the terminal error", async () => {
	run = await createPersistentChatRun("chat")
	void (await finishRun(run, "error", "Provider unavailable"))
	expect(chatStore().messages("chat", { includeStreaming: true })).toEqual([])
	expect(getChatRunRecord(run.id)).toMatchObject({ status: "error", error: "Provider unavailable" })
})
it("splits assistant chronology around an incoming steer without losing the earlier response", async () => {
	vi.useFakeTimers()
	vi.setSystemTime(new Date("2026-10-30T04:15:00.000Z"))
	run = await createPersistentChatRun("chat")
	expect(run.assistantMessageCreatedAt).toBe(Date.parse("2026-10-30T04:15:00.000Z"))
	await emitRunText(run, "first response")
	vi.advanceTimersByTime(60000)
	const incoming = chatStore().appendMessage("chat", "user", textContent("new direction"))!
	await enqueueSteer(run, { messageId: incoming.id, createdAt: incoming.created_at, content: incoming.content })
	expect(await drainSteeringQueue(run)).toEqual([
		{ messageId: incoming.id, createdAt: incoming.created_at, content: incoming.content },
	])
	const next = await splitAssistantMessage(run)
	expect(run.assistantMessageCreatedAt).toBe(Date.parse("2026-10-30T04:16:00.000Z"))
	expect(
		chatStore()
			.messages("chat", { includeStreaming: true })
			.find((m) => m.id === next)?.created_at,
	).toBe(run.assistantMessageCreatedAt)
	expect(next).toBeGreaterThan(incoming.id)
	await emitRunText(run, "second response")
	void (await finishRun(run, "done"))
	expect(
		chatStore()
			.messages("chat")
			.map((message) => message.role),
	).toEqual(["assistant", "user", "assistant"])
	expect(chatStore().messages("chat")[0].content.parts).toEqual([{ type: "text", text: "first response" }])
})
it("isolates active runs by user and closes steering after completion", async () => {
	run = await createPersistentChatRun("chat")
	expect(getSteerableChatRun("chat")).toBe(run)
	expect(runWithUserContext("other", () => getChatRun(run!.id, "chat"))).toBeNull()
	void (await finishRun(run, "done"))
	expect(getSteerableChatRun("chat")).toBeNull()
})
it("supports ephemeral event replay without creating a conversation file", async () => {
	const before = chatStore().list().length
	run = await createEphemeralChatRun()
	await emitRunText(run, "ephemeral response")
	void (await finishRun(run, "done"))
	const listener = vi.fn()
	const observer = await observeChatRun(run, listener)
	await observer.flush()
	expect(listener).toHaveBeenCalledWith({ type: "text", text: "ephemeral response" }, 0)
	await observer.flush()
	expect(listener).toHaveBeenLastCalledWith(null, undefined)
	expect(chatStore().list()).toHaveLength(before)
})

it("does not broadcast unsaved content or leave an active guard when its destination disappears", async () => {
	run = await createPersistentChatRun("chat")
	const listener = vi.fn()
	const observer = await observeChatRun(run, listener)
	chatStore().deleteMessage("chat", run.assistantMessageId)
	await emitRunText(run, "Unsaved reply")
	await expect(emitRunParts(run, [])).rejects.toThrow(/destination/)
	expect(listener).not.toHaveBeenCalled()
	void (await finishRun(run, "done"))
	expect(run.status).toBe("error")
	expect(getChatRun(null, "chat")).toBeNull()
	expect(listener.mock.calls.some(([event]) => (event as { type: string } | null)?.type === "text")).toBe(false)
	await observer.flush()
	expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }), expect.any(Number))
	await observer.flush()
	expect(listener).toHaveBeenLastCalledWith(null, undefined)
})

it("returns the same live run and preserves its registration when an accepted run ID is retried", async () => {
	run = await createPersistentChatRun("chat", "stable-run")
	const before = chatStore().read("chat")
	expect(await createPersistentChatRun("chat", "stable-run")).toBe(run)
	expect(chatStore().read("chat")).toEqual(before)
})
it("isolates identical run IDs across accounts", async () => {
	const first = await runWithUserContext("run-identity-a", async () => {
		fixtureSession(chatStore(), "chat")
		return await createPersistentChatRun("chat", "same")
	})
	const second = await runWithUserContext("run-identity-b", async () => {
		fixtureSession(chatStore(), "chat")
		return await createPersistentChatRun("chat", "same")
	})
	expect(runWithUserContext("run-identity-a", () => getChatRun("same", null))).toBe(first)
	expect(runWithUserContext("run-identity-b", () => getChatRun("same", null))).toBe(second)
	await runWithUserContext("run-identity-a", async () => await finishRun(first, "done"))
	expect(runWithUserContext("run-identity-b", () => getSteerableChatRun("chat"))).toBe(second)
	await runWithUserContext("run-identity-b", async () => await finishRun(second, "done"))
})
it("does not release the newer active run when an older completion arrives", async () => {
	const older = await createPersistentChatRun("chat", "older")
	await finishRun(older, "done")
	run = await createPersistentChatRun("chat", "newer")
	void (await finishRun(older, "done"))
	expect(getSteerableChatRun("chat")).toBe(run)
	void (await finishRun(run, "done"))
})

it("publishes one unread refresh after native finalization and suppresses late completions", async () => {
	run = await createPersistentChatRun("chat")
	const since = recentActivity().at(-1)?.seq ?? 0
	await emitRunText(run, "Public reply")
	expect(pendingReadTokens(chatStore().directory, "chat")).toEqual({})
	await finishRun(run, "done")
	const message = chatStore().messages("chat")[0]
	expect(pendingReadTokens(chatStore().directory, "chat")).toEqual({ [message.id]: publicReplyToken(message) })
	await finishRun(run, "error", "Late error")
	expect(recentActivity(since).filter((event) => event.type === "chat.read-state.updated")).toHaveLength(1)
})
