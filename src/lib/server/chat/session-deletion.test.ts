import { deleteChatSession } from "../../../server/test-conversation-api"
import { afterEach, expect, it, vi } from "vitest"
import { existsSync } from "node:fs"
import { runWithUserContext, currentUserId } from "../core/users"
import { chatStore } from "./file-store"
import { appendChatMessage, createChatSession, updateChatSession } from "./sessions"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { ToolJobExecutor } from "../tools/jobs/executor"

const state = vi.hoisted(() => ({ executor: undefined as ToolJobExecutor | undefined }))
vi.mock("../tools/jobs/service", () => ({ getToolJobExecutor: () => state.executor }))
afterEach(async () => {
	await state.executor?.shutdown()
	state.executor = undefined
})

it.each([false, true])("removes the complete archived=%s file after an active action settles", async (archived) => {
	await runWithUserContext(`delete-active-${archived}`, async () => {
		const session = createChatSession("Delete this conversation")
		if (archived) updateChatSession(session.id, { archived: true })
		const message = appendChatMessage(session.id, "assistant", "Accepted action")!
		const path = chatStore().path(session.id)
		const stale = chatStore().read(session.id)!
		let release!: () => void
		const released = new Promise<void>((resolve) => {
			release = resolve
		})
		let acknowledgeAbort!: () => void
		const abortObserved = new Promise<void>((resolve) => {
			acknowledgeAbort = resolve
		})
		const execute = vi.fn(async (_job, signal: AbortSignal) => {
			await new Promise<void>((resolve) =>
				signal.addEventListener(
					"abort",
					() => {
						acknowledgeAbort()
						resolve()
					},
					{ once: true },
				),
			)
			await released
			return { ok: false, text: "Cancelled without another external effect" }
		})
		state.executor = new ToolJobExecutor(getToolJobStore(), { execute })
		state.executor.store.create({
			name: "read_file",
			args: { path: "discarded-input" },
			callId: "accepted",
			owner: {
				userId: currentUserId(),
				sessionId: session.id,
				runId: "deletion-test",
				messageId: message.id,
				workspace: "/tmp",
			},
			resources: [],
			dependencies: [],
		})
		await state.executor.tick()
		await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
		const removed = deleteChatSession(session.id)
		try {
			await abortObserved
			expect(existsSync(path)).toBe(true)
		} finally {
			release()
		}
		expect(await removed).toBe(true)
		expect(existsSync(path)).toBe(false)
		expect(chatStore().read(session.id)).toBeNull()
		expect(() => chatStore().write(stale)).toThrow(/deleted|does not exist/)
		expect(appendChatMessage(session.id, "assistant", "Late callback")).toBeNull()
		expect(existsSync(path)).toBe(false)
		expect(execute).toHaveBeenCalledOnce()
	})
})

it("shares an in-flight external cancellation and preserves the file until cancellation succeeds", async () => {
	await runWithUserContext("delete-external", async () => {
		const session = createChatSession("Accepted external work")
		const path = chatStore().path(session.id)
		let fail = true
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const cancelExternal = vi.fn(async () => {
			if (fail) throw new Error("Provider unavailable")
			await gate
		})
		state.executor = new ToolJobExecutor(getToolJobStore(), {
			execute: () => Promise.resolve({ ok: true, text: "Accepted" }),
			cancelExternal,
			poll: () => Promise.resolve({ ok: false, text: "External work cancelled" }),
		})
		const job = state.executor.store.create({
			name: "read_file",
			args: {},
			callId: "external",
			owner: { userId: currentUserId(), sessionId: session.id, runId: "external-test", workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		state.executor.store.claim(job.id)
		state.executor.store.pending(job.id, [{ kind: "video", id: "accepted-handle" }], { ok: true, text: "Accepted" })
		await expect(deleteChatSession(session.id)).rejects.toMatchObject({ status: 503 })
		expect(existsSync(path)).toBe(true)
		const failedAttempts = cancelExternal.mock.calls.length
		fail = false
		await vi.waitFor(() => expect(cancelExternal.mock.calls.length).toBeGreaterThan(failedAttempts))
		const acceptedAttempt = cancelExternal.mock.calls.length
		const first = state.executor.cancel(job.id)
		expect(state.executor.cancel(job.id)).toBe(first)
		expect(cancelExternal).toHaveBeenCalledTimes(acceptedAttempt)
		release()
		await vi.waitFor(() => expect(existsSync(path)).toBe(false))
	})
})
