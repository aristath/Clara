import { parseAutonomySessionMetadata } from "../chat/internal-sessions"
import { afterEach, expect, it, vi } from "vitest"
import { rmSync } from "node:fs"
import { SUBCONSCIOUS_TOPICS_DIR, writeTopic, deleteTopic } from "./topics"
import { startAutonomy, stopAutonomy, reloadAutonomyTimers } from "./service"
import { autonomySchedules } from "./schedule"
import * as settingsModule from "../core/settings"
import * as runner from "../chat/runner"
import { createPersistentChatRun, emitRunText, finishRun } from "../chat/run-state"
import { chatStore } from "../chat/file-store"
import { callTestTool as callBuiltinTool } from "../tools/native-tool-test-support"
import { createRunToolExposure } from "../chat/tool-exposure"
import type { Settings } from "@clara/shared"

let release: () => void = () => undefined
afterEach(async () => {
	release()
	await stopAutonomy()
	vi.restoreAllMocks()
	vi.useRealTimers()
	rmSync(SUBCONSCIOUS_TOPICS_DIR, { recursive: true, force: true })
})
it("discovers topic files, serializes turns, follows edits and preserves per-topic minimum intervals on restart", async () => {
	vi.useFakeTimers()
	vi.setSystemTime(100000)
	const settings: Settings = {
		llmBaseUrl: "http://unused.invalid/v1",
		llmApiKey: "test",
		defaultModel: "test",
		workspace: "/tmp",
		contextSize: 32768,
		mcpServers: [],
		autonomy: {
			generic: { enabled: true, intervalMs: 600000, minIdleMs: 0 },
			user: { enabled: false, intervalMs: 600000, minIdleMs: 0 },
		},
	}
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	const firstTurn = new Promise<void>((resolve) => {
		release = resolve
	})
	const calls: string[] = []
	const completions: Promise<void>[] = []
	vi.spyOn(runner, "startPersistentChatRun").mockImplementation(async ({ sessionId }, runId) => {
		const id = sessionId
		calls.push(id)
		const index = calls.length
		const run = await createPersistentChatRun(id, runId)
		const topic = parseAutonomySessionMetadata(chatStore().session(id)?.meta)?.system.topic
		const exposed = createRunToolExposure({
			toolContext: { sessionId: id },
			mcpServers: [],
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
		})
		expect(
			exposed.availableDefinitions!().some((t) => t.type === "function" && t.function.name === "autonomy_rest"),
		).toBe(true)
		const completion = (async () => {
			if (index === 1) await firstTurn
			await callBuiltinTool(
				"autonomy_rest",
				{ minutes: topic === "garden.md" ? 1 : 2 },
				{ sessionId: id, invocationId: `rest-${index}` },
			)
			await emitRunText(run, "An exploration in this thread.")
			await finishRun(run, "done")
		})()
		completions.push(completion)
		return { run, completion }
	})
	writeTopic("garden.md", "Garden questions.", true)
	writeTopic("news.md", "News to explore.", true)
	startAutonomy()
	await vi.advanceTimersByTimeAsync(1)
	await vi.waitFor(() => expect(completions).toHaveLength(1))
	expect(calls).toHaveLength(1)
	deleteTopic("news.md")
	writeTopic("music.md", "Music to explore.", true)
	await reloadAutonomyTimers()
	expect(calls).toHaveLength(1)
	release()
	await completions[0]
	await vi.advanceTimersByTimeAsync(5)
	await vi.waitFor(() => expect(completions).toHaveLength(2))
	expect(calls).toHaveLength(2)
	await completions[1]
	const handle = chatStore("clara")
	const names = calls.map((id) => parseAutonomySessionMetadata(handle.session(id)?.meta)?.system.topic)
	expect(names).toEqual(["garden.md", "music.md"])
	const garden = { kind: "generic" as const, userId: "clara", topic: "garden.md" }
	const music = { ...garden, topic: "music.md" }
	expect(autonomySchedules.read(garden)?.lastRestMinutes).toBe(1)
	await vi.waitFor(() => expect(autonomySchedules.read(music)?.lastRestMinutes).toBe(2))
	await stopAutonomy()
	startAutonomy()
	await vi.advanceTimersByTimeAsync(599000)
	expect(calls).toHaveLength(2)
	await vi.advanceTimersByTimeAsync(1010)
	await vi.waitFor(() => expect(calls).toHaveLength(5))
	expect(calls.filter((id) => parseAutonomySessionMetadata(handle.session(id)?.meta)?.system.topic)).toEqual([
		calls[0],
		calls[1],
		calls[0],
		calls[1],
	])
	expect(handle.messages(calls[0]).filter((m) => m.role === "user")).toHaveLength(2)
	expect(handle.messages(calls[1]).filter((m) => m.role === "user")).toHaveLength(2)
})
