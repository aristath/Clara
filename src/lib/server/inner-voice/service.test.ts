import { loadDeviceSettings, saveDeviceSettings } from "../core/settings"
import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
	start: vi.fn<
		(body: import("../chat/execution").ChatRequestBody & { sessionId: string }) => {
			run: { id: string; abort: AbortController; status: string; assistantContent: string; toolParts: unknown[] }
			completion: Promise<void>
		}
	>(),
	pending: false,
}))
vi.mock("../chat/runner", () => ({ startPersistentChatRun: mocks.start }))
vi.mock("../chat/run-state", () => ({ getChatRun: () => null }))
vi.mock("../chat/queue-store", () => ({ queuedRecords: () => [] }))
vi.mock("../tools/jobs/runtime-store", () => ({
	getToolJobStore: () => ({
		sessionJobs: () => (mocks.pending ? [{ status: "running", mode: "wait" }] : []),
		files: { get: () => null },
	}),
}))
import { runInnerThoughtTick } from "./service"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { normalizeContent } from "@clara/shared"
import { startThought, thoughtState, returnThought } from "./store"
import { runWithUserContext } from "../core/users"
import { beginAgentWork } from "../core/agent-busy"
let id: string
beforeEach(() => {
	saveDeviceSettings({ ...loadDeviceSettings(), subconsciousEnabled: true })
	mocks.start.mockReset()
	mocks.pending = false
	for (const user of ["user-1", "clara"]) for (const s of chatStore(user).sessions()) chatStore(user).delete(s.id)
	fixtureSession(chatStore("user-1"), "source")
	const messageId = chatStore("user-1").appendMessage("source", "assistant", {
		version: 1,
		parts: [
			{
				type: "tool_call",
				name: "inner_thought_start",
				id: "sc_test",
				args: { content: "A thought to explore" },
			},
		],
	})!.id
	id = runWithUserContext("user-1", () =>
		startThought("A thought to explore", { sessionId: "source", messageId, invocationId: "run:sc_test" }),
	)
})
function generation(text: string, status = "done", sideEffect?: () => void) {
	mocks.start.mockImplementationOnce((body) => {
		chatStore().appendMessage(body.sessionId, "assistant", normalizeContent(text))
		sideEffect?.()
		return {
			run: {
				id: `run_${Date.now()}`,
				abort: new AbortController(),
				status,
				assistantContent: text,
				toolParts: [],
			},
			completion: Promise.resolve(),
		}
	})
}
it("allows a directed thought while a normal chat is active", async () => {
	const release = beginAgentWork("chat", "foreground")
	try {
		generation("A directed reflection")
		expect(await runInnerThoughtTick()).toBe(true)
		expect(mocks.start).toHaveBeenCalledOnce()
	} finally {
		release()
	}
})
it("continues with a fresh assistant turn until a selected contribution archives the session", async () => {
	generation("First exploration")
	expect(await runInnerThoughtTick()).toBe(true)
	const first = mocks.start.mock.calls[0][0]
	expect(first.messages).toHaveLength(1)
	expect(first.newThoughtMessageId).toBeUndefined()
	generation("A second thought", "done", () => returnThought(id, "Selected result"))
	expect(await runInnerThoughtTick()).toBe(true)
	const second = mocks.start.mock.calls[1][0]
	expect(second.newThoughtMessageId).toBeTypeOf("number")
	expect(second.messages).toHaveLength(2)
	expect(thoughtState(id)?.status).toBe("returned")
	expect(await runInnerThoughtTick()).toBe(false)
})
it("does not start another inference while accepted work remains pending", async () => {
	mocks.pending = true
	expect(await runInnerThoughtTick()).toBe(false)
	expect(mocks.start).not.toHaveBeenCalled()
})
it("survives a scheduler restart by using the persisted session and last assistant", async () => {
	chatStore("clara").appendMessage(id, "assistant", normalizeContent("Previously thinking"))
	generation("Continue the exploration")
	await runInnerThoughtTick()
	expect(mocks.start.mock.calls[0][0].newThoughtMessageId).toBeTypeOf("number")
	expect(thoughtState(id)?.status).toBe("active")
})
it.each(["error", "done"])(
	"pauses repeated %s failures or identical generations without deleting private work",
	async (status) => {
		for (let i = 0; i < 4; i++) {
			generation("Same output", status)
			await runInnerThoughtTick()
		}
		expect(thoughtState(id)?.status).toBe("paused")
		expect(chatStore("clara").session(id)?.archived_at).toBeNull()
		expect(chatStore("clara").messages(id).length).toBeGreaterThan(2)
		expect(await runInnerThoughtTick()).toBe(false)
	},
)
it("archives a missing source without running a model", async () => {
	chatStore("user-1").delete("source")
	expect(await runInnerThoughtTick()).toBe(false)
	expect(thoughtState(id)?.status).toBe("source_missing")
	expect(mocks.start).not.toHaveBeenCalled()
})

it("holds a disabled private thought intact and resumes when re-enabled", async () => {
	const previous = thoughtState(id)
	saveDeviceSettings({ ...loadDeviceSettings(), subconsciousEnabled: false })
	expect(await runInnerThoughtTick()).toBe(false)
	expect(mocks.start).not.toHaveBeenCalled()
	expect(thoughtState(id)).toEqual(previous)
	saveDeviceSettings({ ...loadDeviceSettings(), subconsciousEnabled: true })
	generation("Resumed exploration")
	expect(await runInnerThoughtTick()).toBe(true)
	expect(mocks.start).toHaveBeenCalledOnce()
})
