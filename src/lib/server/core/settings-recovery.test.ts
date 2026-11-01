import { settingsFault } from "./settings-query.test-support.ts"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
const context = vi.hoisted(() => ({ root: "" }))
vi.mock("./paths.ts", () => ({
	get CLARA_DIR() {
		return context.root
	},
}))
vi.mock("./users.ts", () => ({
	currentUserId: () => "user-1",
	userSettingsPath: () => join(context.root, "users/user-1/settings.json"),
	userDataDir: () => join(context.root, "users/user-1"),
}))
vi.mock("../audio/voice-listener", () => ({ configureVoiceListener: vi.fn() }))
vi.mock("../observability/activity", () => ({ configureActivityHeartbeat: vi.fn() }))
vi.mock("../autonomy/service", () => ({ reloadAutonomyTimers: vi.fn() }))
vi.mock("../integrations/mcp-pool", () => ({ reconcileMcpPool: vi.fn() }))
vi.mock("../integrations/breathing", () => ({ configureDefaultBreathing: vi.fn().mockResolvedValue(undefined) }))
vi.mock("../integrations/breathing-output", () => ({ applyBreathingVolume: vi.fn() }))
vi.mock("../integrations/audio-output", () => ({ applySpeechVolume: vi.fn().mockResolvedValue(undefined) }))
import { loadDeviceSettings, saveDeviceSettings, saveUserPreferences, loadUserPreferences } from "./settings"
import { settingsCall } from "./settings-engine"
import { POST } from "../../../server/routes/api/settings/device/route"
import { configureVoiceListener } from "../audio/voice-listener"
import { reconcileMcpPool } from "../integrations/mcp-pool"
beforeEach(() => {
	context.root = mkdtempSync(join(tmpdir(), "settings-recovery-"))
	settingsFault.mode = ""
	settingsFault.publishAttempts = 0
	vi.clearAllMocks()
})
afterEach(() => {
	vi.restoreAllMocks()
	rmSync(context.root, { recursive: true, force: true })
})
const edit = (defaultModel: string) =>
	POST({
		request: new Request("http://local/api/settings/device", {
			method: "POST",
			body: JSON.stringify({ ...loadDeviceSettings(), defaultModel }),
		}),
	} as Parameters<typeof POST>[0])
it("reconciles a lost published reply once and retries the same prepared save", async () => {
	settingsFault.mode = "lost-reply"
	const result = await edit("published-once")
	expect(result.status).toBe(200)
	expect(settingsFault.publishAttempts).toBe(2)
	expect(loadDeviceSettings().defaultModel).toBe("published-once")
	expect(configureVoiceListener).toHaveBeenCalledTimes(1)
	expect(reconcileMcpPool).toHaveBeenCalledTimes(1)
})
it("keeps original shared storage identity through a worker-independent outage", () => {
	saveDeviceSettings({ ...loadDeviceSettings(), defaultModel: "retained" })
	const original = join(context.root, "original"),
		shared = join(context.root, "shared")
	renameSync(shared, original)
	expect(() => loadDeviceSettings()).toThrow()
	mkdirSync(shared)
	expect(() => loadDeviceSettings()).toThrow("Runtime directory changed")
	expect(readdirSync(shared)).toEqual([])
	rmSync(shared, { recursive: true })
	renameSync(original, shared)
	expect(loadDeviceSettings().defaultModel).toBe("retained")
})
it("keeps known missing configuration unavailable instead of supplying defaults", () => {
	saveDeviceSettings({ ...loadDeviceSettings(), llmApiKey: "retained-key" })
	rmSync(join(context.root, "shared/settings.json"))
	expect(() => loadDeviceSettings()).toThrow("Settings state unavailable")
})
it("makes healthy preferences usable while device configuration needs repair", async () => {
	await saveUserPreferences({ workspace: "/working" })
	mkdirSync(join(context.root, "shared"))
	writeFileSync(join(context.root, "shared/settings.json"), "broken")
	expect(() => loadDeviceSettings()).toThrow("Device settings must contain a JSON object")
	expect(await loadUserPreferences()).toEqual({ workspace: "/working" })
	await saveUserPreferences({ workspace: "/updated" })
	expect(await loadUserPreferences()).toEqual({ workspace: "/updated" })
})
it("roundtrips signed zero and non-finite validation results through the native bridge", () => {
	const base = { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [] }
	const value = settingsCall<{ contextSize: number; memoryContext: { timeoutMs: number } }>("validate-device", {
		value: { ...base, contextSize: -0, memoryContext: { timeoutMs: NaN } },
	})
	expect(Object.is(value.contextSize, -0)).toBe(true)
	expect(value.memoryContext.timeoutMs).toBeNaN()
	expect(() =>
		settingsCall("validate-device", { value: { ...base, memoryStore: { organizationTargetWords: "1_000" } } }),
	).toThrow("must be positive")
})
it("preserves unknown settings without leaking them into the public view", () => {
	mkdirSync(join(context.root, "shared"))
	writeFileSync(
		join(context.root, "shared/settings.json"),
		JSON.stringify({ future: { active: false }, memoryStore: { future: "keep" } }),
	)
	saveDeviceSettings(loadDeviceSettings())
	const raw = JSON.parse(readFileSync(join(context.root, "shared/settings.json"), "utf8")) as {
		future: unknown
		memoryStore: { future: string }
	}
	expect(raw.future).toEqual({ active: false })
	expect(raw.memoryStore.future).toBe("keep")
	expect(loadDeviceSettings()).not.toHaveProperty("future")
})

it("retries a lost preparation reply without publishing or reconciling twice", async () => {
	settingsFault.mode = "lost-prepare"
	const result = await edit("prepared-again")
	expect(result.status).toBe(200)
	expect(settingsFault.publishAttempts).toBe(1)
	expect(loadDeviceSettings().defaultModel).toBe("prepared-again")
	expect(configureVoiceListener).toHaveBeenCalledTimes(1)
	expect(reconcileMcpPool).toHaveBeenCalledTimes(1)
})
it("retains accepted preference input while callers edit their own object", async () => {
	const preferences = { workspace: "/accepted" }
	const pending = saveUserPreferences(preferences)
	preferences.workspace = "/later-edit"
	await pending
	expect(await loadUserPreferences()).toEqual({ workspace: "/accepted" })
})
it("serializes concurrent preference saves against their latest record", async () => {
	await Promise.all([
		saveUserPreferences({ workspace: "/first", defaultBreathingPreset: "keep.wav" }),
		saveUserPreferences({ workspace: "/second" }),
	])
	expect(await loadUserPreferences()).toEqual({ workspace: "/second", defaultBreathingPreset: "keep.wav" })
})

it("does not let a failed save poison a later queued preference save", async () => {
	settingsFault.mode = "before"
	const first = saveUserPreferences({ workspace: "/failed" })
	const second = saveUserPreferences({ workspace: "/healthy" })
	const results = await Promise.allSettled([first, second])
	expect(results[0].status).toBe("rejected")
	expect(results[1].status).toBe("fulfilled")
	expect(await loadUserPreferences()).toEqual({ workspace: "/healthy" })
})
