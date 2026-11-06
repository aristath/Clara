import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { legacyPresence } from "./test-fixtures"
import { describe, expect, it, vi } from "vitest"
import { runWithUserContext } from "../core/users"
import { presenceStore } from "./store"
import { roomContext as nativeRoomContext } from "./context-test-support"
import type { MCPPoolLease } from "../integrations/mcp-pool"

const roomContext = (lease?: MCPPoolLease, limit = 5) =>
	nativeRoomContext(
		lease ?? ({ handles: () => [{ name: "weather", tools: [{ name: "get_weather_details" }] }] } as MCPPoolLease),
		limit,
	)
import { currentRoomWeather } from "./weather"
vi.mock("./weather", () => ({ currentRoomWeather: vi.fn(() => Promise.resolve(undefined)) }))

describe("the room", () => {
	it.each([0, 1, 7])("includes the configured number of entries (%i) without deleting history", async (limit) => {
		await runWithUserContext(`room-limit-${limit}`, async () => {
			for (let i = 0; i < 7; i++)
				presenceStore().write(`limited state ${i}`, `limit-${i}`, Date.now() - 60_000 * (7 - i))
			const room = await roomContext(undefined, limit)
			for (let i = 0; i < 7; i++) expect(room.includes(`"limited state ${i}"`)).toBe(i >= 7 - limit)
			if (limit === 0) {
				expect(room).toContain("Saved presence entries are not included")
				expect(room).not.toContain("No presence entries saved yet")
			}
			expect(presenceStore().list().entries).toHaveLength(7)
		})
	})
	it("keeps saved UTC timestamps stable to whole seconds as the clock advances", async () => {
		const now = Date.parse("2026-10-30T06:15:00.123Z")
		const clock = vi.spyOn(Date, "now").mockReturnValue(now)
		try {
			await runWithUserContext("room-stable-timestamps", async () => {
				const saved = presenceStore().write("I feel curious.", "stable-time", now)
				const initial = await roomContext()
				expect(initial).toBe('- 2026-10-30T06:15:00Z: "I feel curious."')
				clock.mockReturnValue(now + 3 * 86_400_000)
				expect(await roomContext()).toBe(initial)
				expect(presenceStore().read(saved.id)).toEqual(saved)
			})
		} finally {
			clock.mockRestore()
		}
	})
	it("includes only the latest five original states with weather and retains older history", async () => {
		await runWithUserContext("room-profile", async () => {
			const now = Date.parse("2026-10-30T06:15:00Z")
			for (let i = 0; i < 7; i++) presenceStore().write(`state ${i}`, `room-${i}`, now - 60_000 * (7 - i))
			vi.mocked(currentRoomWeather).mockResolvedValueOnce("14°C, overcast")
			const room = await roomContext()
			expect(room).toContain('2026-10-30T06:14:00Z: "state 6"')
			expect(room).not.toContain('"state 0"')
			expect(room).not.toContain('"state 1"')
			expect(room).toContain("Outside in Corinth: 14°C, overcast.")
			expect(presenceStore().list().entries).toHaveLength(7)
		})
	})
	it("handles an empty profile and optional weather failure naturally", async () => {
		vi.mocked(currentRoomWeather).mockRejectedValueOnce(new Error("weather failed"))
		const room = await runWithUserContext("empty-room", () => roomContext())
		expect(room).toContain("No presence entries saved yet")
		expect(room).not.toContain("Outside in Corinth")
		expect(room).not.toContain("weather failed")
	})
	it("continues conversation when presence storage is unavailable, without inventing a state", async () => {
		await runWithUserContext("unavailable-presence", async () => {
			const store = presenceStore()
			mkdirSync(dirname(store.directory), { recursive: true })
			writeFileSync(store.directory, "storage is a file")
			const room = await roomContext()
			expect(room).toContain("Saved presence is temporarily unavailable")
			expect(room).not.toContain("No presence entries saved yet")
			expect(await roomContext(undefined, 0)).toBe("Saved presence entries are not included in this context.")
		})
	})
})

it("fills the configured context count with unique historical entries, keeping the latest copy and all saved files", async () => {
	await runWithUserContext("room-historical-duplicates", async () => {
		const store = presenceStore()
		for (let i = 0; i < 14; i++) legacyPresence(store, `Distinct state ${i}.`, `state-${i}`, 1000 + i)
		for (let i = 0; i < 20; i++)
			legacyPresence(store, i % 2 ? "  Distinct\nstate 13. " : "Distinct state 13.", `duplicate-${i}`, 2000 + i)
		const room = await roomContext(undefined, 12)
		const entries = room.split("\n").filter((line) => line.startsWith("- "))
		expect(entries).toHaveLength(12)
		expect(entries[0]).toContain('"  Distinct\\nstate 13. "')
		for (let i = 2; i < 13; i++) expect(room).toContain(`"Distinct state ${i}."`)
		expect(room).not.toContain('"Distinct state 0."')
		expect(room).not.toContain('"Distinct state 1."')
		expect(store.list(100).entries).toHaveLength(34)
	})
})
