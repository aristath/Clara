import { observeChatRun } from "./live-test-support"
import { deleteChatSession, deleteChatMessages } from "../../../server/test-conversation-api"
import { afterEach, expect, it, vi } from "vitest"
import { runWithUserContext } from "../core/users"
import { chatStore, FileChatStore } from "./file-store"
import { mutateConversation } from "./mutation-engine"
import { subscribeActivity } from "../observability/activity"
import { createChatSession, appendChatMessage, updateChatSession } from "./sessions"
import { readFileSync, writeFileSync } from "node:fs"
import { createPersistentChatRun, emitRunText, finishRun, hasRunningChatRun } from "./run-state"

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

it("keeps publication recovery silent for a store with notifications disabled", async () => {
	await runWithUserContext("mutation-silent-recovery", async () => {
		const session = createChatSession("Silent recovery"),
			files = chatStore()
		const saved = files.appendMessage(session.id, "assistant", "Accepted", { requestId: "silent-receipt" })!
		await Promise.resolve()
		const activity = vi.fn()
		const stopActivity = subscribeActivity(activity)
		try {
			const silent = new FileChatStore(files.directory, files.userId, false)
			expect(
				mutateConversation(silent, "append", {
					sessionId: session.id,
					role: "assistant",
					content: "Accepted",
					requestId: "silent-receipt",
					recovering: true,
				}),
			).toEqual(saved)
			await Promise.resolve()
			expect(activity).not.toHaveBeenCalled()
		} finally {
			await stopActivity()
		}
	})
})

it("preserves repair errors and damaged bytes while healthy conversations remain editable", () => {
	runWithUserContext("mutation-damaged-history", () => {
		const damaged = createChatSession("Damaged"),
			healthy = createChatSession("Healthy")
		appendChatMessage(damaged.id, "user", "Retain this source")
		const path = chatStore().path(damaged.id)
		const broken = readFileSync(path, "utf8").replace(/(<!-- clara:message -->\n)[^\n]+/, "$1{broken")
		writeFileSync(path, broken)
		for (const work of [
			() => appendChatMessage(damaged.id, "user", "Preserve me"),
			() => updateChatSession(damaged.id, { name: "Must not overwrite damage" }),
		]) {
			let failure: unknown
			try {
				work()
			} catch (cause) {
				failure = cause
			}
			expect(failure).toMatchObject({ status: 422 })
			expect((failure as { body: { message: string } }).body.message).toContain(
				`Conversation ${damaged.id}.md needs repair:`,
			)
			expect(readFileSync(path, "utf8")).toBe(broken)
		}
		expect(updateChatSession(healthy.id, { name: "Still healthy" })?.name).toBe("Still healthy")
	})
})

it.each([
	["clear", true],
	["clear", false],
	["delete", true],
	["delete", false],
] as const)(
	"finishes an active run after %s with prior messages=%s without publishing discarded pending text",
	async (command, priorMessages) => {
		await runWithUserContext(`mutation-cancel-${command}-${priorMessages}`, async () => {
			const session = createChatSession("Active conversation")
			if (priorMessages) appendChatMessage(session.id, "user", "Question")
			const run = await createPersistentChatRun(session.id)
			// This fixture owns the synthetic producer. Settle its original run
			// when the real cancellation arrives, as native execution does.
			const completion = new Promise<void>((resolve, reject) => {
				run.abort.signal.addEventListener(
					"abort",
					() => {
						void finishRun(run, "cancelled").then(resolve, reject)
					},
					{ once: true },
				)
			})
			const listener = vi.fn()
			const observer = await observeChatRun(run, listener)
			// Keep the batch pending while the public request crosses the owner
			// transport. Cancellation must discard unflushed output.
			vi.useFakeTimers()
			await emitRunText(run, "Unpublished pending text")
			expect(
				command === "clear" ? await deleteChatMessages(session.id) : await deleteChatSession(session.id),
			).toBe(true)
			expect(run.abort.signal.aborted).toBe(true)
			await completion
			await observer.flush()
			expect(run.status).toBe("cancelled")
			expect(hasRunningChatRun(session.id)).toBe(false)
			expect(run.pendingMessageEvents).toEqual([])
			expect(listener.mock.calls).toEqual([[null, undefined]])
			if (command === "clear") expect(chatStore().messages(session.id)).toEqual([])
			else expect(chatStore().read(session.id)).toBeNull()
		})
	},
)

it("preserves the original append receipt without changing history on replay", () => {
	runWithUserContext("mutation-append-notifications", () => {
		const session = createChatSession("Notifications"),
			files = chatStore()
		const first = files.appendMessage(session.id, "assistant", "Accepted", { requestId: "accepted-once" })
		const revision = files.historyRevision(session.id)
		expect(files.appendMessage(session.id, "assistant", "Accepted", { requestId: "accepted-once" })).toEqual(first)
		expect(files.historyRevision(session.id)).toBe(revision)
		expect(() => files.appendMessage(session.id, "assistant", "Different", { requestId: "accepted-once" })).toThrow(
			/different message content/,
		)
	})
})
