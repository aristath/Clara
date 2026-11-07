import { afterEach, expect, it, vi } from "vitest"
const effects = vi.hoisted(() => ({
	seed: vi.fn(),
	volume: vi.fn(),
	speech: vi.fn().mockResolvedValue(undefined),
	breathing: vi.fn().mockResolvedValue(undefined),
	voice: vi.fn().mockResolvedValue(undefined),
	mcp: vi.fn(),
	heartbeat: vi.fn(),
	autonomy: vi.fn().mockResolvedValue(undefined),
	preset: vi.fn().mockResolvedValue(undefined),
	agenda: vi.fn(),
	syncStatus: vi.fn(),
	syncRun: vi.fn(),
}))
vi.mock("$lib/server/integrations/breathing-output", () => ({ applyBreathingVolume: effects.volume }))
vi.mock("$lib/server/integrations/audio-output", () => ({ applySpeechVolume: effects.speech }))
vi.mock("$lib/server/integrations/breathing", () => ({ configureDefaultBreathing: effects.breathing }))
vi.mock("$lib/server/audio/voice-listener", () => ({ configureVoiceListener: effects.voice }))
vi.mock("$lib/server/integrations/mcp-pool", () => ({ reconcileMcpPool: effects.mcp }))
vi.mock("$lib/server/observability/activity", () => ({ configureActivityHeartbeat: effects.heartbeat }))
vi.mock("$lib/server/autonomy/service", () => ({ reloadAutonomyTimers: effects.autonomy }))
vi.mock("$lib/server/integrations/sound-breathing", () => ({ getDefaultBreathingPreset: effects.preset }))
vi.mock("$lib/server/core/identity", () => ({ seedSoul: effects.seed }))
vi.mock("$lib/server/mobile", () => ({
	mobileAccessState: () => ({ enabled: true, host: "paired.example", port: 44444 }),
}))
vi.mock("$lib/server/events/store", () => ({ notifyEventChange: effects.agenda }))
vi.mock("$lib/server/calendar/sync", () => ({
	calendarSyncStatus: effects.syncStatus,
	runCalendarSync: effects.syncRun,
}))
import { currentUserId } from "$lib/server/core/users"
import { ownerEffect } from "./owner-effects"
import { encodeGoValues, decodeGoValues } from "$lib/server/core/go-values"
import { domainObservations } from "$lib/server/core/domain-client"
import { randomUUID } from "node:crypto"

afterEach(() => vi.restoreAllMocks())

it.each([NaN, Infinity, -Infinity, -0])(
	"retains special number %s without interpreting user metadata",
	async (offset) => {
		const callId = randomUUID()
		const args = { offset, numbers: [{ value: "Infinity", path: ["literal"] }] }
		try {
			const response = await ownerEffect(
				new Request("http://private/_clara/effects", {
					method: "POST",
					body: JSON.stringify(
						encodeGoValues({
							action: "domainObservations",
							userId: "user-1",
							args: { pending: { callId, args } },
						}),
					),
				}),
			)
			expect(response.status).toBe(200)
			const reply = decodeGoValues(await response.json()) as {
				value: { active: { callId: string; args: unknown }[] }
			}
			expect(reply.value.active.find((row) => row.callId === callId)?.args).toEqual(args)
		} finally {
			domainObservations({ settled: callId })
		}
	},
)

it("preserves deferred identity initialization without holding login open", async () => {
	let complete!: () => void
	effects.seed.mockImplementationOnce((_user: string, deferred: () => void) => {
		deferred()
		return new Promise<void>((resolve) => {
			complete = resolve
		})
	})
	const response = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "seedSoul", userId: "user-1", args: { deferredOK: true } }),
		}),
	)
	expect(response.status).toBe(200)
	expect(await response.json()).toEqual({ value: null })
	expect(effects.seed).toHaveBeenCalledWith("user-1", expect.any(Function))
	complete()
})
it.each([false, true])("handles identity rejection after deferral: %s", async (deferredFirst) => {
	let reject!: (error: Error) => void
	effects.seed.mockImplementationOnce((_user: string, deferred: () => void) => {
		if (deferredFirst) deferred()
		return new Promise<void>((_resolve, fail) => {
			reject = fail
		})
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const pending = ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "seedSoul", userId: "user-1", args: { deferredOK: true } }),
		}),
	)
	await vi.waitFor(() => expect(reject).toBeTypeOf("function"))
	if (deferredFirst) expect((await pending).status).toBe(200)
	reject(new Error("seed needs repair"))
	expect((await pending).status).toBe(200)
	await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("SOUL initialization deferred:", "seed needs repair"))
})
it("reads the remaining mobile transport state", async () => {
	const state = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "mobileState", userId: "user-2" }),
		}),
	)
	expect(await state.json()).toEqual({ value: { enabled: true, host: "paired.example", port: 44444 } })
})
it("does not dispatch arbitrary actions", async () => {
	const response = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "constructor", userId: "user-1", args: {} }),
		}),
	)
	expect(response.status).toBe(404)
})

it("applies Go-published device settings to all live consumers despite a failed speech update", async () => {
	vi.clearAllMocks()
	effects.speech.mockRejectedValueOnce(new Error("audio temporarily unavailable"))
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
	const servers = [{ name: "selected", command: "fixture" }]
	const response = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({
				action: "settingsDeviceApplied",
				userId: "user-1",
				args: {
					previous: { breathingVolume: 0.5 },
					saved: { breathingVolume: 0.8, mcpServers: servers, activityHeartbeatMs: 45000 },
				},
			}),
		}),
	)
	expect(response.status).toBe(200)
	expect(effects.volume).toHaveBeenCalledWith(0.8)
	expect(effects.speech).toHaveBeenCalledOnce()
	expect(effects.breathing).toHaveBeenCalledOnce()
	expect(effects.voice).toHaveBeenCalledOnce()
	expect(effects.mcp).toHaveBeenCalledWith(servers)
	expect(effects.heartbeat).toHaveBeenCalledWith(45000)
	expect(effects.autonomy).toHaveBeenCalledOnce()
	expect(error).toHaveBeenCalledWith("Failed to update active speech volume:", expect.any(Error))
})

it("validates selected breathing presets and forwards the user reconciliation flag", async () => {
	vi.clearAllMocks()
	for (const [action, args] of [
		["validateBreathingPreset", { id: "selected.wav" }],
		["settingsUserApplied", { force: true }],
	] as const) {
		const response = await ownerEffect(
			new Request("http://private/_clara/effects", {
				method: "POST",
				body: JSON.stringify({ action, userId: "user-2", args }),
			}),
		)
		expect(response.status).toBe(200)
	}
	expect(effects.preset).toHaveBeenCalledWith("selected.wav")
	expect(effects.breathing).toHaveBeenCalledWith(true)
})

it.each(["agendaChanged", "calendarSyncStatus", "runCalendarSync"] as const)(
	"keeps %s connected to its single execution owner and selected profile",
	async (action) => {
		const selected =
			action === "agendaChanged"
				? effects.agenda
				: action === "calendarSyncStatus"
					? effects.syncStatus
					: effects.syncRun
		const value = action === "agendaChanged" ? null : { running: false, errors: [], calendars: [] }
		selected.mockImplementationOnce(() => {
			expect(currentUserId()).toBe("user-2")
			return value
		})
		const response = await ownerEffect(
			new Request("http://private/_clara/effects", {
				method: "POST",
				body: JSON.stringify({ action, userId: "user-2" }),
			}),
		)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ value })
		expect(selected).toHaveBeenCalledOnce()
	},
)
