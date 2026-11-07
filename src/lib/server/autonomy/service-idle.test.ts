import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Settings } from "@clara/shared"
import { beginAgentWork } from "../core/agent-busy"
import { chatStore } from "../chat/file-store"
import { fixtureMessage, fixtureRunRecord, fixtureSession } from "../chat/file-test-support"
import { autonomySessionMetadata } from "../chat/internal-sessions"
import { runAutonomyTick, startAutonomy, stopAutonomy } from "./service"
import { deleteTopic, writeTopic } from "./topics"
import { autonomySchedules } from "./schedule"
import * as settingsModule from "../core/settings"
import * as runner from "../chat/runner"
import { createPersistentChatRun, finishRun } from "../chat/run-state"

const finished = 2_000_000
const quiet = 10 * 60_000
const settings: Settings = {
	llmBaseUrl: "http://unused.invalid/v1",
	llmApiKey: "test",
	defaultModel: "test",
	contextSize: 32768,
	workspace: "/tmp",
	mcpServers: [],
	autonomy: {
		generic: { enabled: true, intervalMs: 600000, minIdleMs: quiet },
		user: { enabled: false, intervalMs: 600000, minIdleMs: 60000 },
	},
}
const runTurn = vi.fn(() => Promise.resolve("A private reflection."))

function normalChat(user = "user-1") {
	const files = chatStore(user)
	fixtureSession(files, "normal", "A normal chat", 1000)
	fixtureMessage(files, "normal", "user", "A question", 1000)
	return files
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(finished)
	runTurn.mockClear()
	for (const user of ["user-1", "clara", "second-profile"])
		for (const session of chatStore(user).sessions()) chatStore(user).delete(session.id)
})
afterEach(() => {
	deleteTopic("quiet-test.md")
	vi.useRealTimers()
})

it.each([undefined, "quiet-test.md"])("waits ten minutes after response completion for %s", async (topic) => {
	const files = normalChat()
	const messageId = fixtureMessage(files, "normal", "assistant", "A long response", 1100)
	files.updateMessage("normal", messageId, (message) => {
		message.finalized_at = finished
	})
	if (topic) writeTopic(topic, "An interest to explore.", true)
	expect(await runAutonomyTick({ settings, topic, now: finished + quiet - 1, runTurn })).toEqual({
		ran: false,
		response: null,
	})
	expect(runTurn).not.toHaveBeenCalled()
	expect((await runAutonomyTick({ settings, topic, now: finished + quiet, runTurn })).ran).toBe(true)
})

it.each(["done", "error", "cancelled", "interrupted"] as const)(
	"uses the saved %s completion time even without an assistant message",
	async (status) => {
		const files = normalChat()
		fixtureRunRecord(files, "normal-run", "Normal turn", "normal", status, 1000, finished)
		expect((await runAutonomyTick({ settings, now: finished + quiet - 1, runTurn })).ran).toBe(false)
		expect((await runAutonomyTick({ settings, now: finished + quiet, runTurn })).ran).toBe(true)
	},
)

it("resets the wait when a new normal message arrives in another profile", async () => {
	const files = normalChat("second-profile")
	fixtureMessage(files, "normal", "user", "Another question", finished + quiet - 1000)
	expect((await runAutonomyTick({ settings, now: finished + quiet, runTurn })).ran).toBe(false)
	expect((await runAutonomyTick({ settings, now: finished + 2 * quiet - 1000, runTurn })).ran).toBe(true)
})

it("does not start while a normal chat is active, however old its first message is", async () => {
	normalChat()
	const release = beginAgentWork("chat", "long-chat", 1000)
	try {
		expect((await runAutonomyTick({ settings, now: finished + quiet, runTurn })).ran).toBe(false)
		expect(runTurn).not.toHaveBeenCalled()
	} finally {
		release()
	}
})

it("rechecks chat activity after asynchronous context preparation", async () => {
	normalChat()
	const pending = runAutonomyTick({ settings, now: finished + quiet, runTurn })
	const release = beginAgentWork("chat", "arrived-during-preparation")
	try {
		expect((await pending).ran).toBe(false)
		expect(runTurn).not.toHaveBeenCalled()
	} finally {
		release()
	}
})

it("does not count private reflections, directed thoughts or playbooks as normal chats", async () => {
	normalChat()
	const files = chatStore("clara")
	for (const [id, meta] of [
		["autonomy", autonomySessionMetadata("generic", "clara")],
		["directed", { system: { kind: "inner_thought", ownerUserId: "clara" } }],
	] as const) {
		fixtureSession(files, id)
		files.update(id, (chat) => {
			chat.metadata.meta = { ...meta }
		})
		fixtureMessage(files, id, "assistant", "Private thought", finished + quiet)
	}
	const releaseInner = beginAgentWork("inner", "directed")
	const releasePlaybook = beginAgentWork("playbook", "independent-playbook")
	try {
		expect((await runAutonomyTick({ settings, now: finished + quiet, runTurn })).ran).toBe(true)
	} finally {
		releaseInner()
		releasePlaybook()
	}
})

it("lets an already-started autonomy request finish when a normal chat arrives", async () => {
	const files = normalChat()
	let complete!: (value: string) => void
	const active = vi.fn(
		() =>
			new Promise<string>((resolve) => {
				complete = resolve
			}),
	)
	const pending = runAutonomyTick({ settings, now: finished + quiet, runTurn: active })
	await vi.advanceTimersByTimeAsync(0)
	expect(active).toHaveBeenCalledOnce()
	const release = beginAgentWork("chat", "new-chat")
	try {
		fixtureMessage(files, "normal", "user", "I am back", finished + quiet)
		complete("Finished reflection")
		expect(await pending).toEqual({ ran: true, response: "Finished reflection" })
		expect((await runAutonomyTick({ settings, now: finished + quiet, runTurn })).ran).toBe(false)
	} finally {
		release()
	}
})

it("keeps a due topic scheduled while waiting, then starts it at the quiet boundary", async () => {
	const files = normalChat()
	const messageId = fixtureMessage(files, "normal", "assistant", "A response", 1100)
	files.updateMessage("normal", messageId, (message) => {
		message.finalized_at = finished
	})
	writeTopic("quiet-test.md", "An interest to explore.", true)
	autonomySchedules.defer({ kind: "generic", userId: "clara" }, 86_400_000, finished)
	const scope = { kind: "generic" as const, userId: "clara", topic: "quiet-test.md" }
	const due = autonomySchedules.ensure(scope, quiet, finished).nextWakeAt
	const load = vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	const start = vi.spyOn(runner, "startPersistentChatRun").mockImplementation(async ({ sessionId }, runId) => {
		const run = await createPersistentChatRun(sessionId, runId)
		await finishRun(run, "done")
		return { run, completion: Promise.resolve() }
	})
	try {
		vi.setSystemTime(finished + quiet - 1000)
		startAutonomy()
		await vi.advanceTimersByTimeAsync(1)
		expect(start).not.toHaveBeenCalled()
		expect(autonomySchedules.read(scope)?.nextWakeAt).toBe(due)
		await vi.advanceTimersByTimeAsync(1000)
		expect(start).toHaveBeenCalledOnce()
	} finally {
		await stopAutonomy()
		start.mockRestore()
		load.mockRestore()
	}
})
