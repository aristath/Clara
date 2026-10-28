import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>()
	return { ...actual, renameSync: vi.fn(actual.renameSync), fsyncSync: vi.fn(actual.fsyncSync) }
})

let root: string, path: string
beforeEach(async () => {
	vi.resetModules()
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	vi.mocked(fs.renameSync).mockImplementation(actual.renameSync)
	vi.mocked(fs.fsyncSync).mockImplementation(actual.fsyncSync)
	root = fs.mkdtempSync(join(tmpdir(), "device-settings-"))
	path = join(root, "shared/settings.json")
	vi.doMock("./paths.ts", () => ({ CLARA_DIR: root }))
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.doUnmock("./paths.ts")
	fs.rmSync(root, { recursive: true, force: true })
})

describe("file device settings", () => {
	it("starts empty and stores exact private settings in one file", async () => {
		const store = await import("./device-settings")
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
		expect((await import("./device-settings")).readDeviceSettingsRecord()).toEqual(config)
	})
	it("reports damaged settings and reads the primary again after an explicit repair", async () => {
		const store = await import("./device-settings")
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
		{ memoryStore: null },
		{ memoryStore: { embeddingApiKey: null } },
		{ memoryStore: { embeddingModel: { invalid: "secret" } } },
		{ toolPermissions: { profiles: { chat: { tools: { generate_image: null } } } } },
		{ autonomy: { generic: { enabled: "false" } } },
		{},
		{ soulUpdate: { enabled: null } },
	])("rejects malformed persisted fields without changing their bytes: %j", async (invalid) => {
		const store = await import("./device-settings")
		const config = {
			llmApiKey: "retained-key",
			mcpServers: [{ name: "retained", command: "unused" }],
			memoryStore: { embeddingApiKey: "retained-memory-key" },
		}
		store.writeDeviceSettingsRecord(config)
		const text = JSON.stringify({ ...config, ...invalid })
		fs.writeFileSync(path, text)
		if (Object.keys(invalid).length) expect(() => store.readDeviceSettingsRecord()).toThrow()
		else expect(store.readDeviceSettingsRecord()).toEqual(config)
		expect(fs.readFileSync(path, "utf8")).toBe(text)
	})
	it("rejects malformed new settings before replacing the primary", async () => {
		const store = await import("./device-settings")
		store.writeDeviceSettingsRecord({ llmApiKey: "retained-key" })
		const previous = fs.readFileSync(path)
		expect(() => store.writeDeviceSettingsRecord({ llmApiKey: null })).toThrow("Invalid device settings field")
		expect(fs.readFileSync(path)).toEqual(previous)
	})
	it("leaves the previous settings intact when replacement fails, then permits retry", async () => {
		const store = await import("./device-settings")
		store.writeDeviceSettingsRecord({ defaultModel: "working" })
		vi.mocked(fs.renameSync).mockImplementationOnce(() => {
			throw new Error("publication failed")
		})
		expect(() => store.writeDeviceSettingsRecord({ defaultModel: "failed" })).toThrow("publication failed")
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "working" })
		store.writeDeviceSettingsRecord({ defaultModel: "retried" })
		expect(store.readDeviceSettingsRecord().defaultModel).toBe("retried")
		expect(fs.readdirSync(join(root, "shared"))).toEqual(["settings.json"])
	})
	it.each([
		[1, false],
		[2, true],
	] as const)("reports publication correctly when flush %i fails", async (failedFlush, published) => {
		const store = await import("./device-settings")
		const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
		let flushes = 0
		vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
			if (++flushes === failedFlush) throw new Error("flush failed")
			actual.fsyncSync(fd)
		})
		const config = { defaultModel: "initial" }
		expect(() => store.writeDeviceSettingsRecord(config)).toThrow(
			published ? store.DeviceSettingsPublishedError : "flush failed",
		)
		expect(fs.existsSync(path)).toBe(published)
		expect(store.readDeviceSettingsRecord()).toEqual(published ? config : {})
		vi.mocked(fs.fsyncSync).mockImplementation(actual.fsyncSync)
		store.writeDeviceSettingsRecord({ defaultModel: "retried" })
		expect(fs.readdirSync(join(root, "shared"))).toEqual(["settings.json"])
	})
	it("rejects a symlinked settings file", async () => {
		fs.mkdirSync(join(root, "shared"))
		fs.symlinkSync(join(root, "missing-secret"), path)
		const store = await import("./device-settings")
		expect(() => store.readDeviceSettingsRecord()).toThrow()
		expect(() => store.writeDeviceSettingsRecord({})).toThrow()
		expect(fs.lstatSync(path).isSymbolicLink()).toBe(true)
	})
})
