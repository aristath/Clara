import { existsSync, readFileSync, renameSync } from "node:fs"
import { expect, it, vi } from "vitest"
import { deviceSettingsPath } from "./device-settings"
import { loadDeviceSettings } from "./settings"
import { subscribeSyncAvailable, type SyncAvailableSignal } from "../sync/change-signal"

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>()
	return { ...actual, renameSync: vi.fn(actual.renameSync) }
})
vi.mock("../audio/voice-listener", () => ({ configureVoiceListener: vi.fn() }))
vi.mock("../observability/activity", () => ({ configureActivityHeartbeat: vi.fn() }))
vi.mock("../autonomy/service", () => ({ reloadAutonomyTimers: vi.fn() }))
vi.mock("../integrations/mcp-pool", () => ({ reconcileMcpPool: vi.fn() }))
vi.mock("../integrations/breathing-output", () => ({ applyBreathingVolume: vi.fn() }))
vi.mock("../integrations/breathing", () => ({ configureDefaultBreathing: vi.fn().mockResolvedValue(undefined) }))
vi.mock("../integrations/audio-output", () => ({ applySpeechVolume: vi.fn().mockResolvedValue(undefined) }))

it("reconciles a first save published through the backup, reports the failure, and permits retry", async () => {
	const { POST } = await import("../../../server/routes/api/settings/device/route")
	const { configureVoiceListener } = await import("../audio/voice-listener")
	const { reconcileMcpPool } = await import("../integrations/mcp-pool")
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	const path = deviceSettingsPath()
	expect(existsSync(path)).toBe(false)
	expect(existsSync(`${path}.bak`)).toBe(false)
	const body = {
		...loadDeviceSettings(),
		defaultModel: "initial-model",
		mcpServers: [{ name: "initial-server", command: "never-run" }],
	}
	const request = () =>
		({
			request: new Request("http://test/api/settings/device", { method: "POST", body: JSON.stringify(body) }),
		}) as Parameters<typeof POST>[0]
	const signals: SyncAvailableSignal[] = []
	const unsubscribe = subscribeSyncAvailable((signal) => signals.push(signal))
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	vi.mocked(renameSync).mockImplementation((from, to) => {
		if (to === path) throw new Error("Simulated primary publication failure")
		actual.renameSync(from, to)
	})
	try {
		await expect(POST(request())).rejects.toMatchObject({
			status: 500,
			message: "Settings were applied, but saving did not finish. Please retry saving.",
		})
		expect(existsSync(path)).toBe(false)
		expect(JSON.parse(readFileSync(`${path}.bak`, "utf8"))).toMatchObject({ defaultModel: "initial-model" })
		expect(loadDeviceSettings()).toMatchObject({ defaultModel: "initial-model", mcpServers: body.mcpServers })
		expect(configureVoiceListener).toHaveBeenCalledOnce()
		expect(reconcileMcpPool).toHaveBeenCalledOnce()
		expect(vi.mocked(reconcileMcpPool).mock.calls[0][0]).toMatchObject(body.mcpServers)
		expect(signals).toHaveLength(1)
		expect(signals[0]).toMatchObject({ userId: null, entities: ["settings"] })
	} finally {
		vi.mocked(renameSync).mockImplementation(actual.renameSync)
		warning.mockRestore()
		unsubscribe()
	}
	const retry = await POST(request())
	expect(retry.status).toBe(200)
	expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ defaultModel: "initial-model" })
})
