import { loadDeviceSettings, saveDeviceSettings } from "../core/settings-unit.test-support"
import { beforeEach, expect, it, vi } from "vitest"
import { chmodSync, renameSync } from "node:fs"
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
		files: { get: () => null, request: () => mocks.pending },
	}),
}))
import { runInnerThoughtTick } from "./service"
import { chatStore } from "../chat/file-store"
import { fixtureSession, resetTestChatFiles } from "../chat/file-test-support"
import { normalizeContent } from "@clara/shared"
import { startThought, thoughtState, returnThought, resumeThought } from "./store"
import * as bridge from "../chat/conversation-engine"
import { GoTransportError } from "../core/go-engine"
import { runWithUserContext } from "../core/users"
import { beginAgentWork } from "../core/agent-busy"
let id: string
beforeEach(() => {
	saveDeviceSettings({ ...loadDeviceSettings(), subconsciousEnabled: true })
	mocks.start.mockReset()
	mocks.pending = false
	for (const user of ["user-1", "clara"]) resetTestChatFiles(chatStore(user))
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

it("keeps a resume accepted while the scheduler awaits a lost completion reply", async () => {
	for (let i = 0; i < 2; i++) {
		generation("", "error")
		await runInnerThoughtTick()
	}
	let losses = 2,
		resumed: Promise<void> | undefined
	const original = bridge.conversationQuery
	const loss = vi.spyOn(bridge, "conversationQuery").mockImplementation((request) => {
		const reply = original(request)
		if (request.action === "thought" && request.command === "completion" && losses > 0) {
			if (--losses === 1) {
				resumed = runWithUserContext("clara", () => resumeThought(id))
				void resumed.catch(() => undefined)
			}
			throw new GoTransportError("Completion accepted; reply lost")
		}
		return reply
	})
	try {
		generation("", "error")
		expect(await runInnerThoughtTick()).toBe(true)
		expect(resumed).toBeDefined()
		await resumed
		expect(losses).toBe(0)
		expect(thoughtState(id)).toMatchObject({ status: "active", failures: 0, repetitions: 0 })
		expect(thoughtState(id)?.pauseReason).toBeUndefined()
	} finally {
		loss.mockRestore()
	}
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

it("defers an unavailable source while continuing another healthy private session", async () => {
	const source = chatStore("other")
	fixtureSession(source, "healthy-source")
	const message = source.appendMessage("healthy-source", "assistant", {
		version: 1,
		parts: [
			{
				type: "tool_call",
				id: "healthy_call",
				name: "inner_thought_start",
				args: { content: "Healthy thought" },
			},
		],
	})!
	const healthy = runWithUserContext("other", () =>
		startThought("Healthy thought", {
			sessionId: "healthy-source",
			messageId: message.id,
			invocationId: "run:healthy_call",
		}),
	)
	chatStore("clara").update(id, (chat) => {
		chat.metadata.updated_at = 1000
	})
	const directory = chatStore("user-1").directory
	renameSync(directory, directory + ".held")
	try {
		generation("Healthy session continued")
		expect(await runInnerThoughtTick()).toBe(true)
		expect(mocks.start).toHaveBeenCalledOnce()
		expect(mocks.start.mock.calls[0][0].sessionId).toBe(healthy)
		expect(thoughtState(id)?.status).toBe("active")
	} finally {
		renameSync(directory + ".held", directory)
	}
})

it.skipIf(process.getuid?.() === 0)(
	"handles a rejected generation while its last-run metadata awaits storage repair",
	async () => {
		const directory = chatStore("clara").directory
		mocks.start.mockImplementationOnce(() => {
			chmodSync(directory, 0o500)
			return {
				run: {
					id: "rejected-run",
					abort: new AbortController(),
					status: "error",
					assistantContent: "",
					toolParts: [],
				},
				completion: Promise.reject(new Error("Generation unavailable")),
			}
		})
		const tick = runInnerThoughtTick()
		try {
			await new Promise((resolve) => setTimeout(resolve, 30))
		} finally {
			chmodSync(directory, 0o700)
		}
		expect(await tick).toBe(false)
		expect(thoughtState(id)?.status).toBe("active")
	},
)
