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
	it("starts fresh without opening SQLite and keeps configured false, zero, empty and secret values private", async () => {
		fs.writeFileSync(join(root, "app.sqlite"), "not a database")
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
		for (const file of [path, `${path}.bak`]) {
			expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(config)
			expect(fs.statSync(file).mode & 0o777).toBe(0o600)
		}
		expect(fs.statSync(join(root, "shared")).mode & 0o777).toBe(0o700)
		const copy = store.readDeviceSettingsRecord()
		;(copy.nested as { value: boolean }).value = true
		expect(store.readDeviceSettingsRecord()).toEqual(config)
	})

	it("keeps the latest loaded configuration during damage, leaves the broken file intact, and retries after repair", async () => {
		const store = await import("./device-settings")
		store.writeDeviceSettingsRecord({ defaultModel: "first" })
		store.writeDeviceSettingsRecord({ defaultModel: "latest" })
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		fs.writeFileSync(path, "broken file containing a private-key")
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "latest" })
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "latest" })
		expect(warning).toHaveBeenCalledOnce()
		expect(warning.mock.calls.flat().join(" ")).not.toContain("private-key")
		expect(fs.readFileSync(path, "utf8")).toBe("broken file containing a private-key")
		fs.writeFileSync(path, JSON.stringify({ defaultModel: "repaired" }))
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "repaired" })
	})

	it("preserves partial nested settings, explicit empty/false/zero values, and unknown nested fields", async () => {
		const store = await import("./device-settings")
		const config = {
			wakeWord: { enabled: false },
			toolPermissions: { profiles: { chat: { default: "allow", tools: {} } } },
			autonomy: { generic: { minIdleMs: 0 } },
			soulUpdate: { enabled: false },
			memoryStore: {
				mem0: {
					embeddingApiKey: "",
					embeddingDims: 0,
					vectorStoreConfig: { port: "5432", extra: null },
					futureSetting: { value: null },
				},
			},
		}
		store.writeDeviceSettingsRecord(config)
		expect(store.readDeviceSettingsRecord()).toEqual(config)
		vi.resetModules()
		const restarted = await import("./device-settings")
		expect(restarted.readDeviceSettingsRecord()).toEqual(config)
	})

	it.each(["missing", "damaged"])(
		"recovers after a process restart from the durable backup with a %s primary and supports explicit repair",
		async (condition) => {
			const original = await import("./device-settings")
			original.writeDeviceSettingsRecord({ llmApiKey: "retained-key", defaultModel: "previous" })
			original.writeDeviceSettingsRecord({ llmApiKey: "retained-key", defaultModel: "newer" })
			if (condition === "missing") fs.unlinkSync(path)
			else fs.writeFileSync(path, "damaged configuration")
			vi.resetModules()
			const restarted = await import("./device-settings")
			vi.spyOn(console, "warn").mockImplementation(() => undefined)
			expect(restarted.readDeviceSettingsRecord()).toEqual({
				llmApiKey: "retained-key",
				defaultModel: "previous",
			})
			if (condition === "missing") expect(fs.existsSync(path)).toBe(false)
			else expect(fs.readFileSync(path, "utf8")).toBe("damaged configuration")
			restarted.writeDeviceSettingsRecord({ llmApiKey: "retained-key", defaultModel: "repaired" })
			expect(restarted.readDeviceSettingsRecord().defaultModel).toBe("repaired")
		},
	)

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
		{ memoryStore: { mem0: null } },
		{ memoryStore: { mem0: { embeddingApiKey: null } } },
		{ memoryStore: { mem0: { llmApiKey: { invalid: "secret" } } } },
		{ toolPermissions: { profiles: { chat: { tools: { generate_image: null } } } } },
		{ autonomy: { generic: { enabled: "false" } } },
		{ postRunHook: { playbookId: null } },
		{ soulUpdate: { enabled: null } },
		{ pipe: { enabled: "false" } },
	])("recovers instead of caching malformed supplied fields: %j", async (invalid) => {
		const original = await import("./device-settings")
		const config = {
			llmApiKey: "retained-key",
			mcpServers: [{ name: "retained", command: "unused" }],
			memoryStore: { mem0: { embeddingApiKey: "retained-memory-key" } },
		}
		original.writeDeviceSettingsRecord(config)
		const damaged = JSON.stringify({ ...config, ...invalid })
		fs.writeFileSync(path, damaged)
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		expect(original.readDeviceSettingsRecord()).toEqual(config)
		vi.resetModules()
		const restarted = await import("./device-settings")
		expect(restarted.readDeviceSettingsRecord()).toEqual(config)
		expect(fs.readFileSync(path, "utf8")).toBe(damaged)
		restarted.writeDeviceSettingsRecord({ ...config, defaultModel: "edited" })
		expect(JSON.parse(fs.readFileSync(`${path}.bak`, "utf8"))).toEqual(config)
		expect(restarted.readDeviceSettingsRecord()).toEqual({ ...config, defaultModel: "edited" })
	})

	it.each(["not-json with a secret", "[]", "null"])(
		"never replaces unrecoverable configuration with defaults: %s",
		async (text) => {
			fs.mkdirSync(join(root, "shared"))
			fs.writeFileSync(path, text)
			fs.writeFileSync(`${path}.bak`, "broken backup")
			const store = await import("./device-settings")
			expect(() => store.readDeviceSettingsRecord()).toThrow("No readable device settings")
			expect(() => store.writeDeviceSettingsRecord({ defaultModel: "defaults" })).toThrow(
				"No readable device settings",
			)
			expect(fs.readFileSync(path, "utf8")).toBe(text)
			expect(fs.readFileSync(`${path}.bak`, "utf8")).toBe("broken backup")
		},
	)

	it("rejects malformed new values before touching the valid configuration or backup", async () => {
		const store = await import("./device-settings")
		store.writeDeviceSettingsRecord({ llmApiKey: "retained-key" })
		const primary = fs.readFileSync(path),
			backup = fs.readFileSync(`${path}.bak`)
		expect(() => store.writeDeviceSettingsRecord({ llmApiKey: null })).toThrow("Invalid device settings field")
		expect(fs.readFileSync(path)).toEqual(primary)
		expect(fs.readFileSync(`${path}.bak`)).toEqual(backup)
	})

	it("reports a failed publication, preserves the previous settings and backup, and succeeds when retried", async () => {
		const store = await import("./device-settings")
		store.writeDeviceSettingsRecord({ defaultModel: "working" })
		const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
		vi.mocked(fs.renameSync).mockImplementation((from, to) => {
			if (to === path) throw new Error("Simulated failed publication")
			actual.renameSync(from, to)
		})
		expect(() => store.writeDeviceSettingsRecord({ defaultModel: "failed" })).toThrow(
			"Simulated failed publication",
		)
		expect(JSON.parse(fs.readFileSync(path, "utf8"))).toEqual({ defaultModel: "working" })
		expect(JSON.parse(fs.readFileSync(`${path}.bak`, "utf8"))).toEqual({ defaultModel: "working" })
		expect(fs.readdirSync(join(root, "shared")).sort()).toEqual(["settings.json", "settings.json.bak"])
		vi.mocked(fs.renameSync).mockImplementation(actual.renameSync)
		store.writeDeviceSettingsRecord({ defaultModel: "retried" })
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "retried" })
	})

	it("keeps the canonical file intact when flushing a new backup fails", async () => {
		const store = await import("./device-settings")
		store.writeDeviceSettingsRecord({ defaultModel: "working" })
		vi.mocked(fs.fsyncSync).mockImplementationOnce(() => {
			throw new Error("Simulated disk failure")
		})
		expect(() => store.writeDeviceSettingsRecord({ defaultModel: "failed" })).toThrow("Simulated disk failure")
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "working" })
		expect(fs.readdirSync(join(root, "shared")).sort()).toEqual(["settings.json", "settings.json.bak"])
	})

	it.each([
		[1, false],
		[2, true],
		[3, true],
		[4, true],
	] as const)(
		"handles a first-save failure at flush %i according to whether settings are visible",
		async (failedFlush, published) => {
			const store = await import("./device-settings")
			const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
			const config = { defaultModel: "initial", llmApiKey: "initial-key" }
			expect(store.readDeviceSettingsRecord()).toEqual({})
			let flushes = 0
			vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
				if (++flushes === failedFlush) throw new Error("Simulated first-save flush failure")
				actual.fsyncSync(fd)
			})
			expect(() => store.writeDeviceSettingsRecord(config)).toThrow(
				published ? store.DeviceSettingsPublishedError : "Simulated first-save flush failure",
			)
			expect(fs.existsSync(path)).toBe(failedFlush === 4)
			expect(fs.existsSync(`${path}.bak`)).toBe(published)
			vi.spyOn(console, "warn").mockImplementation(() => undefined)
			expect(store.readDeviceSettingsRecord()).toEqual(published ? config : {})
			vi.mocked(fs.fsyncSync).mockImplementation(actual.fsyncSync)
			vi.resetModules()
			const restarted = await import("./device-settings")
			expect(restarted.readDeviceSettingsRecord()).toEqual(published ? config : {})
			restarted.writeDeviceSettingsRecord({ ...config, defaultModel: "retried" })
			expect(restarted.readDeviceSettingsRecord().defaultModel).toBe("retried")
			expect(fs.readdirSync(join(root, "shared")).sort()).toEqual(["settings.json", "settings.json.bak"])
		},
	)

	it("retains the published settings and backup when their final directory flush fails", async () => {
		const store = await import("./device-settings")
		store.writeDeviceSettingsRecord({ defaultModel: "previous" })
		const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
		let flushes = 0
		vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
			if (++flushes === 4) throw new Error("Simulated directory flush failure")
			actual.fsyncSync(fd)
		})
		expect(() => store.writeDeviceSettingsRecord({ defaultModel: "published" })).toThrow(
			store.DeviceSettingsPublishedError,
		)
		expect(JSON.parse(fs.readFileSync(path, "utf8"))).toEqual({ defaultModel: "published" })
		expect(JSON.parse(fs.readFileSync(`${path}.bak`, "utf8"))).toEqual({ defaultModel: "previous" })
		// The last-good cache must follow publication too, even if the next read fails.
		fs.writeFileSync(path, "damaged")
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "published" })
		vi.mocked(fs.fsyncSync).mockImplementation(actual.fsyncSync)
		store.writeDeviceSettingsRecord({ defaultModel: "retried" })
		expect(store.readDeviceSettingsRecord()).toEqual({ defaultModel: "retried" })
	})

	it("does not follow a symlink or treat it as a new installation", async () => {
		fs.mkdirSync(join(root, "shared"))
		fs.symlinkSync(join(root, "missing-secret"), path)
		const store = await import("./device-settings")
		expect(() => store.readDeviceSettingsRecord()).toThrow("No readable device settings")
		expect(() => store.writeDeviceSettingsRecord({})).toThrow()
		expect(fs.lstatSync(path).isSymbolicLink()).toBe(true)
	})
})
