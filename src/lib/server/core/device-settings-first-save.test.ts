import { existsSync, readFileSync, renameSync } from "node:fs"
import { expect, it, vi } from "vitest"
import { deviceSettingsPath } from "./device-settings"
import { loadDeviceSettings } from "./settings"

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

it("rejects an unpublished first save without reconciliation and permits retry", async () => {
	const { POST } = await import("../../../server/routes/api/settings/device/route")
	const { configureVoiceListener } = await import("../audio/voice-listener")
	const { reconcileMcpPool } = await import("../integrations/mcp-pool")
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	const path = deviceSettingsPath()
	expect(existsSync(path)).toBe(false)
	const body = {
		...loadDeviceSettings(),
		defaultModel: "initial-model",
		mcpServers: [{ name: "initial-server", command: "never-run" }],
	}
	const request = () =>
		({
			request: new Request("http://test/api/settings/device", { method: "POST", body: JSON.stringify(body) }),
		}) as Parameters<typeof POST>[0]

	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	vi.mocked(renameSync).mockImplementation((from, to) => {
		if (to === path) throw new Error("Simulated primary publication failure")
		actual.renameSync(from, to)
	})
	try {
		await expect(POST(request())).rejects.toThrow("Simulated primary publication failure")
		expect(existsSync(path)).toBe(false)

		expect(loadDeviceSettings().defaultModel).not.toBe("initial-model")
		expect(configureVoiceListener).not.toHaveBeenCalled()
		expect(reconcileMcpPool).not.toHaveBeenCalled()
	} finally {
		vi.mocked(renameSync).mockImplementation(actual.renameSync)
		warning.mockRestore()
	}
	const retry = await POST(request())
	expect(retry.status).toBe(200)
	expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ defaultModel: "initial-model" })
})
