import { afterEach, beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
	levels: new Map<string, (level: { peak: number; available: boolean }) => void>(),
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

const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
beforeEach(() => {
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
