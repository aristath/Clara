import { settingsFault, installSettingsFault } from "./settings-query.test-support.ts"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

let root: string, path: string
beforeEach(async () => {
	vi.resetModules()
	settingsFault.mode = ""
	settingsFault.publishAttempts = 0
	root = fs.mkdtempSync(join(tmpdir(), "device-settings-"))
	path = join(root, "shared/settings.json")
	vi.doMock("./paths.ts", () => ({ CLARA_DIR: root }))
	await installSettingsFault()
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.doUnmock("./paths.ts")
	fs.rmSync(root, { recursive: true, force: true })
})

describe("file device settings", () => {
	it("starts empty and stores exact private settings in one file", async () => {
		const store = await import("./settings-unit.test-support")
		expect(store.readDeviceSettingsRecord()).toEqual({})
		const config = {
			llmApiKey: " key\n",
			audioAutoPlay: false,
			speechVolume: 0,
			defaultModel: "",
			nested: { value: false },
		}
		store.writeDeviceSettingsRecord(config)
		expect(store.readDeviceSettingsRecord()).toEqual(config)
		expect(fs.readdirSync(join(root, "shared"))).toEqual(["settings.json"])
		expect(fs.statSync(path).mode & 0o777).toBe(0o600)
		expect(fs.statSync(join(root, "shared")).mode & 0o777).toBe(0o700)
		const read = store.readDeviceSettingsRecord()
		;(read.nested as { value: boolean }).value = true
		expect(store.readDeviceSettingsRecord()).toEqual(config)
		vi.resetModules()
		expect((await import("./settings-unit.test-support")).readDeviceSettingsRecord()).toEqual(config)
	})
	it("reports damaged settings and reads the primary again after an explicit repair", async () => {
		const store = await import("./settings-unit.test-support")
		store.writeDeviceSettingsRecord({ defaultModel: "previous" })
		fs.writeFileSync(path, "damaged configuration")
		expect(() => store.readDeviceSettingsRecord()).toThrow()
		expect(fs.readFileSync(path, "utf8")).toBe("damaged configuration")
		store.writeDeviceSettingsRecord({ defaultModel: "repaired" })
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "repaired" })
		expect(fs.readdirSync(join(root, "shared"))).toEqual(["settings.json"])
	})
	it.each([
		{ llmApiKey: null },
		{ mcpServers: "invalid" },
		{ mcpServers: [null] },
		{ mcpServers: [{ command: "unused" }] },
		{ mcpServers: [{ name: 123 }] },
		{ mcpServers: [{ name: "test", args: [123] }] },
		{ mcpServers: [{ name: "test", env: { TOKEN: null } }] },
		{ reasoningLevels: [123] },
		{ wakeWord: [] },
		{ wakeWord: { enabled: "false" } },
		{ toolPermissions: { profiles: { chat: { tools: { generate_image: null } } } } },
		{ autonomy: { generic: { enabled: "false" } } },
		{},
		{ soulUpdate: { enabled: null } },
	])("rejects malformed persisted fields without changing their bytes: %j", async (invalid) => {
		const store = await import("./settings-unit.test-support")
		const config = {
			llmApiKey: "retained-key",
			mcpServers: [{ name: "retained", command: "unused" }],
		}
		store.writeDeviceSettingsRecord(config)
		const text = JSON.stringify({ ...config, ...invalid })
		fs.writeFileSync(path, text)
		if (Object.keys(invalid).length) expect(() => store.readDeviceSettingsRecord()).toThrow()
		else expect(store.readDeviceSettingsRecord()).toEqual(config)
		expect(fs.readFileSync(path, "utf8")).toBe(text)
	})
	it("rejects malformed new settings before replacing the primary", async () => {
		const store = await import("./settings-unit.test-support")
		store.writeDeviceSettingsRecord({ llmApiKey: "retained-key" })
		const previous = fs.readFileSync(path)
		expect(() => store.writeDeviceSettingsRecord({ llmApiKey: null })).toThrow("Invalid device settings field")
		expect(fs.readFileSync(path)).toEqual(previous)
	})
	it("leaves the previous settings intact when replacement fails, then permits retry", async () => {
		const store = await import("./settings-unit.test-support")
		const { settingsMutation } = await import("./settings-engine")
		store.writeDeviceSettingsRecord({ defaultModel: "working" })
		settingsFault.mode = "before"
		await expect(settingsMutation("write-device", { value: { defaultModel: "failed" } })).rejects.toThrow(
			"Simulated primary publication failure",
		)
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "working" })
		store.writeDeviceSettingsRecord({ defaultModel: "retried" })
		expect(store.readDeviceSettingsRecord().defaultModel).toBe("retried")
		expect(fs.readdirSync(join(root, "shared"))).toEqual(["settings.json"])
	})
	it.each([
		[1, false],
		[2, true],
	] as const)("reports publication correctly when flush %i fails", async (failedFlush, published) => {
		const store = await import("./settings-unit.test-support")
		const { settingsMutation } = await import("./settings-engine")
		settingsFault.mode = published ? "directory-flush" : "file-flush"
		const config = { defaultModel: "initial" }
		await expect(settingsMutation("write-device", { value: config })).rejects.toThrow(
			published ? store.SettingsPublishedError : "Simulated flush failure",
		)
		expect(fs.existsSync(path)).toBe(published)
		expect(store.readDeviceSettingsRecord()).toEqual(published ? config : {})
		settingsFault.mode = ""
		store.writeDeviceSettingsRecord({ defaultModel: "retried" })
		expect(fs.readdirSync(join(root, "shared"))).toEqual(["settings.json"])
	})
	it("rejects a symlinked settings file", async () => {
		fs.mkdirSync(join(root, "shared"))
		fs.symlinkSync(join(root, "missing-secret"), path)
		const store = await import("./settings-unit.test-support")
		expect(() => store.readDeviceSettingsRecord()).toThrow()
		expect(() => store.writeDeviceSettingsRecord({})).toThrow()
		expect(fs.lstatSync(path).isSymbolicLink()).toBe(true)
	})
})
