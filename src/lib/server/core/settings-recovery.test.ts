import { settingsFault, installSettingsFault } from "./settings-query.test-support.ts"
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
let settings: typeof import("./settings-unit.test-support")
let settingsCall: (typeof import("./settings-engine"))["settingsCall"]
beforeEach(async () => {
	vi.resetModules()
	context.root = mkdtempSync(join(tmpdir(), "settings-recovery-"))
	settingsFault.mode = ""
	settingsFault.publishAttempts = 0
	vi.clearAllMocks()
	settings = await import("./settings-unit.test-support")
	settingsCall = (await import("./settings-engine")).settingsCall
	await installSettingsFault()
})
afterEach(() => {
	vi.restoreAllMocks()
	rmSync(context.root, { recursive: true, force: true })
})
const edit = (defaultModel: string) =>
	settings.saveDeviceSettingsFromEditor({ ...settings.loadDeviceSettings(), defaultModel })
it("reconciles a lost published reply once and retries the same prepared save", async () => {
	settingsFault.mode = "lost-reply"
	const result = await edit("published-once")
	expect(result.saved.defaultModel).toBe(settings.loadDeviceSettings().defaultModel)
	expect(settingsFault.publishAttempts).toBe(2)
	expect(settings.loadDeviceSettings().defaultModel).toBe("published-once")
})
it("keeps original shared storage identity through a worker-independent outage", () => {
	settings.saveDeviceSettings({ ...settings.loadDeviceSettings(), defaultModel: "retained" })
	const original = join(context.root, "original"),
		shared = join(context.root, "shared")
	renameSync(shared, original)
	expect(() => settings.loadDeviceSettings()).toThrow()
	mkdirSync(shared)
	expect(() => settings.loadDeviceSettings()).toThrow("Runtime directory changed")
	expect(readdirSync(shared)).toEqual([])
	rmSync(shared, { recursive: true })
	renameSync(original, shared)
	expect(settings.loadDeviceSettings().defaultModel).toBe("retained")
})
it("keeps known missing configuration unavailable instead of supplying defaults", () => {
	settings.saveDeviceSettings({ ...settings.loadDeviceSettings(), llmApiKey: "retained-key" })
	rmSync(join(context.root, "shared/settings.json"))
	expect(() => settings.loadDeviceSettings()).toThrow("Settings state unavailable")
})
it("makes healthy preferences usable while device configuration needs repair", async () => {
	await settings.saveUserPreferences({ workspace: "/working" })
	mkdirSync(join(context.root, "shared"))
	writeFileSync(join(context.root, "shared/settings.json"), "broken")
	expect(() => settings.loadDeviceSettings()).toThrow("Device settings must contain a JSON object")
	expect(await settings.loadUserPreferences()).toEqual({ workspace: "/working" })
	await settings.saveUserPreferences({ workspace: "/updated" })
	expect(await settings.loadUserPreferences()).toEqual({ workspace: "/updated" })
})
it("roundtrips signed zero and non-finite validation results through the native bridge", () => {
	const base = { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [] }
	const value = settingsCall<{ contextSize: number; memoryContext: { timeoutMs: number } }>("validate-device", {
		value: { ...base, contextSize: -0, memoryContext: { timeoutMs: NaN } },
	})
	expect(Object.is(value.contextSize, -0)).toBe(true)
	expect(value.memoryContext.timeoutMs).toBeNaN()
})
it("preserves unknown settings without leaking them into the public view", () => {
	mkdirSync(join(context.root, "shared"))
	writeFileSync(
		join(context.root, "shared/settings.json"),
		JSON.stringify({ future: { active: false }, futureOptions: { future: "keep" } }),
	)
	settings.saveDeviceSettings(settings.loadDeviceSettings())
	const raw = JSON.parse(readFileSync(join(context.root, "shared/settings.json"), "utf8")) as {
		future: unknown
		futureOptions: { future: string }
	}
	expect(raw.future).toEqual({ active: false })
	expect(raw.futureOptions.future).toBe("keep")
	expect(settings.loadDeviceSettings()).not.toHaveProperty("future")
})

it("retries a lost preparation reply without publishing twice", async () => {
	settingsFault.mode = "lost-prepare"
	const result = await edit("prepared-again")
	expect(result.saved.defaultModel).toBe(settings.loadDeviceSettings().defaultModel)
	expect(settingsFault.publishAttempts).toBe(1)
	expect(settings.loadDeviceSettings().defaultModel).toBe("prepared-again")
})
it("retains accepted preference input while callers edit their own object", async () => {
	const preferences = { workspace: "/accepted" }
	const pending = settings.saveUserPreferences(preferences)
	preferences.workspace = "/later-edit"
	await pending
	expect(await settings.loadUserPreferences()).toEqual({ workspace: "/accepted" })
})
it("serializes concurrent preference saves against their latest record", async () => {
	await Promise.all([
		settings.saveUserPreferences({ workspace: "/first", defaultBreathingPreset: "keep.wav" }),
		settings.saveUserPreferences({ workspace: "/second" }),
	])
	expect(await settings.loadUserPreferences()).toEqual({ workspace: "/second", defaultBreathingPreset: "keep.wav" })
})

it("does not let a failed save poison a later queued preference save", async () => {
	settingsFault.mode = "before"
	const first = settings.saveUserPreferences({ workspace: "/failed" })
	const second = settings.saveUserPreferences({ workspace: "/healthy" })
	const results = await Promise.allSettled([first, second])
	expect(results[0].status).toBe("rejected")
	expect(results[1].status).toBe("fulfilled")
	expect(await settings.loadUserPreferences()).toEqual({ workspace: "/healthy" })
})
