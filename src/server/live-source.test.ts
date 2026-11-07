import { afterEach, beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
	owner: "user-1",
	levels: new Map<string, (level: { peak: number; available: boolean }) => void>(),
}))
vi.mock("$lib/server/core/app-store", () => ({
	getAppHandle: () => ({
		getPlaybookRun: (id: string) =>
			id === "p-run"
				? {
						id,
						playbookId: "p",
						runAsUserId: mocks.owner,
						triggeringUserId: mocks.owner,
					}
				: null,
	}),
}))
vi.mock("$lib/server/integrations/input-meter", () => ({
	subscribeInputMeter: (_user: string, callback: (level: { peak: number; available: boolean }) => void) => {
		mocks.levels.set("input", callback)
		return () => mocks.levels.delete("input")
	},
}))
vi.mock("$lib/server/integrations/playback-meter", () => ({
	subscribePlaybackMeter: (_user: string, callback: (level: { peak: number; available: boolean }) => void) => {
		mocks.levels.set("output", callback)
		return () => mocks.levels.delete("output")
	},
}))
import { liveSourceEffect } from "./live-source"
import { startLiveRunStream, emitToLiveRunStream, finishLiveRunStream } from "$lib/server/playbooks/live-run-streams"

const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
beforeEach(() => {
	mocks.owner = "user-1"
	mocks.levels.clear()
})
afterEach(async () => {
	await Promise.all(readers.splice(0).map((reader) => reader.cancel()))
})
function source(channel: string) {
	const response = liveSourceEffect(
		{ channel, runId: "p-run", playbookId: "p" },
		"user-1",
		new Request("http://fixture/effects"),
	)
	const reader = response.body!.getReader()
	readers.push(reader)
	return reader
}
async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) {
	const result = await reader.read()
	expect(result.done).toBe(false)
	return JSON.parse(new TextDecoder().decode(result.value)) as Record<string, unknown>
}

it("supplies the actual playbook record, retained replay and combined token snapshot without stopping execution", async () => {
	const entry = startLiveRunStream("p-run")
	emitToLiveRunStream("p-run", { type: "node:start", id: "a", label: "A" })
	const reader = source("playbook")
	expect(await frame(reader)).toMatchObject({
		type: "ready",
		available: true,
		record: { id: "p-run", playbookId: "p" },
	})
	const started = await frame(reader)
	expect(started.type).toBe("line")
	expect(started.data).toContain("node:start")
	emitToLiveRunStream("p-run", { type: "node:token", id: "a", text: "First" })
	emitToLiveRunStream("p-run", { type: "node:token", id: "a", text: " second" })
	const tokens = await frame(reader)
	expect(tokens.type).toBe("line")
	expect(tokens.data).toContain("First second")
	await reader.cancel()
	expect(entry.listeners.size).toBe(0)
	expect(entry.abort.signal.aborted).toBe(false)
})

it("ends the finite playbook stream after publishing the retained completion", async () => {
	const entry = startLiveRunStream("p-run")
	emitToLiveRunStream("p-run", { type: "done" })
	finishLiveRunStream("p-run", "done")
	const reader = source("playbook")
	await frame(reader)
	const completed = await frame(reader)
	expect(completed.type).toBe("line")
	expect(completed.data).toContain("done")
	expect((await reader.read()).done).toBe(true)
	expect(entry.listeners.size).toBe(0)
	expect(entry.abort.signal.aborted).toBe(false)
})

it("carries the canonical caller-scoped record for Go to authorize", async () => {
	startLiveRunStream("p-run")
	mocks.owner = "other"
	const reader = source("playbook")
	expect(await frame(reader)).toMatchObject({
		type: "ready",
		record: { runAsUserId: "other", triggeringUserId: "other" },
	})
})

it.each(["input", "output"])(
	"coalesces %s meter facts and releases the physical subscription on cancellation",
	async (channel) => {
		const reader = source(channel)
		for (let index = 0; index <= 100; index++) mocks.levels.get(channel)!({ peak: index / 100, available: true })
		expect(await frame(reader)).toEqual({ type: "level", peak: 1, available: true })
		await reader.cancel()
		expect(mocks.levels.has(channel)).toBe(false)
	},
)
