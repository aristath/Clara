import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
const state = vi.hoisted(() => ({
	config: "",
	calls: [] as { name: string; args: Record<string, unknown> }[],
	events: new Map<string, string[]>(),
	release: undefined as (() => void) | undefined,
	held: false,
	hold: false,
	leases: 0,
	releases: 0,
}))
vi.mock("../core/agenda-engine", async (original) => {
	const actual = await original<typeof import("../core/agenda-engine")>()
	const input = (q: Record<string, unknown>) =>
		q.domain === "calendar-sync" ? { ...q, calendarConfig: state.config } : q
	return {
		...actual,
		agendaQuery: <T>(q: Record<string, unknown>) => actual.agendaQuery<T>(input(q)),
		agendaQueryAsync: <T>(q: Record<string, unknown>) => actual.agendaQueryAsync<T>(input(q)),
	}
})
vi.mock("../core/settings", () => ({ loadDeviceSettings: () => ({ mcpServers: [{ name: "evolution" }] }) }))
vi.mock("../integrations/mcp-pool", () => ({
	acquireMcpPool: () => {
		state.leases++
		return Promise.resolve({
			ensureConnected: () =>
				Promise.resolve({
					tools: [{ name: "calendar_sync_snapshot" }, { name: "calendar_sync_write" }],
				}),
			release: () => {
				state.releases++
				return Promise.resolve()
			},
		})
	},
}))
vi.mock("../integrations/mcp", () => ({
	callMCPToolByRawName: async (_handle: unknown, name: string, args: Record<string, unknown>) => {
		state.calls.push({ name, args })
		if (name === "calendar_sync_snapshot") {
			if (state.hold) {
				state.held = true
				await new Promise<void>((resolve) => {
					state.release = resolve
				})
			}
			return JSON.stringify({
				writable: true,
				events: [...state.events].map(([uid, components]) => ({ uid, version: "v1", components })),
			})
		}
		const uid = args.event_uid as string,
			components = args.components as string[]
		if (components.length) state.events.set(uid, components)
		else state.events.delete(uid)
		return JSON.stringify({ version: components.length ? "v1" : null, components })
	},
}))
import { createEventStore, __setEventHandleForTests, type EventHandle } from "../events/store"
import { calendarSyncConfig, calendarSyncStatus, runCalendarSync, stopCalendarSync } from "./sync"
let root: string, store: EventHandle
function configuration(sync: unknown) {
	writeFileSync(
		state.config,
		JSON.stringify({
			timeZone: "Europe/Athens",
			maxRequestBytes: 268435456,
			maxResponseBytes: 134217728,
			pageSize: 1000,
			sync,
		}),
	)
}
const sync = {
	server: "evolution",
	intervalMs: 60000,
	calendars: [{ uid: "main", name: "Main" }],
	defaultCalendar: "main",
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-calendar-sync-service-"))
	state.config = join(root, "calendar.json")
	configuration(sync)
	state.calls = []
	state.events.clear()
	state.release = undefined
	state.held = false
	state.hold = false
	state.leases = 0
	state.releases = 0
	store = createEventStore(join(root, "events"))
	__setEventHandleForTests(store)
})
afterEach(async () => {
	state.release?.()
	await stopCalendarSync()
	store.close()
	__setEventHandleForTests(null)
	rmSync(root, { recursive: true, force: true })
})
it("preserves manual sync status and uses the real native owner through the MCP adapter", async () => {
	await store.createItem({ title: "Lunch", at: "2026-10-29T12:00", duration: "PT1H" })
	const result = await runCalendarSync()
	expect(result).toMatchObject({ running: false, errors: [], calendars: sync.calendars })
	expect(result.lastSuccessAt).toEqual(expect.any(Number))
	expect(state.calls.map((call) => call.name)).toEqual(["calendar_sync_snapshot", "calendar_sync_write"])
	expect(state.calls[1].args).toMatchObject({
		calendar_uid: "main",
		expected_version: null,
		components: [expect.stringContaining("SUMMARY:Lunch")],
	})
	expect(String(state.calls[1].args.event_uid)).toMatch(/^clara-1-/)
	expect(state.releases).toBe(state.leases)
	expect((await runCalendarSync()).errors).toEqual([])
	expect(state.calls.filter((call) => call.name === "calendar_sync_write")).toHaveLength(1)
})
it("coalesces overlapping passes and drains a cancelled snapshot without applying it", async () => {
	state.hold = true
	const first = runCalendarSync(),
		second = runCalendarSync()
	expect(second).toBe(first)
	await expect.poll(() => state.held).toBe(true)
	const stopped = stopCalendarSync()
	state.release!()
	await stopped
	await first
	expect(calendarSyncStatus().running).toBe(false)
	expect(state.calls).toHaveLength(1)
	expect(state.releases).toBe(1)
	expect(existsSync(join(root, "events", "initialized"))).toBe(false)
})
it("keeps disabled or invalid configuration out of MCP and event storage", async () => {
	configuration({ ...sync, calendars: [] })
	expect(calendarSyncConfig()).toBe(null)
	expect((await runCalendarSync()).calendars).toEqual([])
	configuration({ ...sync, defaultCalendar: "missing" })
	expect((await runCalendarSync()).errors).toEqual(["Invalid calendar sync configuration"])
	expect(state.leases).toBe(0)
	expect(existsSync(join(root, "events", "initialized"))).toBe(false)
})
