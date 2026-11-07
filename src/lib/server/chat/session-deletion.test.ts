import { deleteChatSession } from "../../../server/test-conversation-api"
import { afterEach, expect, it, vi } from "vitest"
import { existsSync } from "node:fs"
import { runWithUserContext, currentUserId } from "../core/users"
import { chatStore } from "./file-store"
import { appendChatMessage, createChatSession, updateChatSession } from "./sessions"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { enqueueToolJob, cancelToolJob, startToolJobs, stopToolJobs } from "../tools/jobs/service"
import type { ToolJob } from "../tools/jobs/model"

const physical = vi.hoisted(() => ({ image: vi.fn(), poll: vi.fn(), cancel: vi.fn() }))
vi.mock("../playbooks/image-render", () => ({ renderImage: physical.image }))
vi.mock("../tools/jobs/backend", () => ({ pollVideoJob: physical.poll, cancelVideoJobs: physical.cancel }))
const releases: (() => void)[] = []
afterEach(async () => {
	for (const release of releases.splice(0)) release()
	await stopToolJobs()
	vi.resetAllMocks()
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
		const execute = physical.image.mockImplementation(async (_job: ToolJob, signal: AbortSignal) => {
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
		releases.push(release)
		await enqueueToolJob({
			name: "image_render",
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
		await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce(), { timeout: 5000 })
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
			cancelled = true
		})
		physical.cancel.mockImplementation(cancelExternal)
		let cancelled = false
		physical.poll.mockImplementation(() =>
			Promise.resolve(cancelled ? { ok: false, text: "External work cancelled" } : null),
		)
		releases.push(release)
		const store = getToolJobStore()
		const job = store.create({
			name: "image_render",
			args: {},
			callId: "external",
			owner: { userId: currentUserId(), sessionId: session.id, runId: "external-test", workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		store.claim(job.id)
		store.pending(job.id, [{ kind: "video", id: "accepted-handle" }], { ok: true, text: "Accepted" })
		startToolJobs()
		await expect(deleteChatSession(session.id)).rejects.toMatchObject({ status: 503 })
		expect(existsSync(path)).toBe(true)
		const failedAttempts = cancelExternal.mock.calls.length
		fail = false
		await vi.waitFor(() => expect(cancelExternal.mock.calls.length).toBeGreaterThan(failedAttempts), {
			timeout: 5000,
		})
		const acceptedAttempt = cancelExternal.mock.calls.length
		const first = cancelToolJob(job.id)
		const second = cancelToolJob(job.id)
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(cancelExternal).toHaveBeenCalledTimes(acceptedAttempt)
		expect(existsSync(path)).toBe(true)
		release()
		await Promise.all([first, second])
		await vi.waitFor(() => expect(existsSync(path)).toBe(false), { timeout: 5000 })
	})
})
