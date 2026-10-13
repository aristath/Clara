import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	root: "",
	selected: "",
	default: "",
	editable: true,
	load: vi.fn(),
	save: vi.fn(),
	stop: vi.fn(),
	configure: vi.fn(),
	remove: vi.fn(),
	rename: vi.fn(),
	getMedia: vi.fn(),
}))
vi.mock("../core/settings", () => ({ loadSettings: mocks.load, saveUserPreferences: mocks.save }))
vi.mock("../core/user-db", () => ({ stmts: {}, getUserStateHandle: vi.fn() }))
vi.mock("../integrations/breathing", () => ({ endBreathing: mocks.stop, configureDefaultBreathing: mocks.configure }))
vi.mock("../integrations/breathing-output", () => ({
	breathingSelection: () => (mocks.selected ? { preset: { filename: mocks.selected } } : null),
}))
vi.mock("../integrations/breathing-presets", () => ({
	breathingPresetDir: () => mocks.root,
	listBreathingMediaFiles: vi.fn(),
	getBreathingMediaFile: mocks.getMedia,
	deleteBreathingPreset: mocks.remove,
	updateBreathingMedia: mocks.rename,
	editBreathingPresets: async (work: () => Promise<unknown>) => {
		if (!mocks.editable) throw new Error("Generation busy")
		return work()
	},
}))
import { deleteMedia, renameMedia } from "./media-library"
beforeEach(async () => {
	vi.clearAllMocks()
	mocks.root = await mkdtemp(join(tmpdir(), "clara-media-library-"))
	await writeFile(join(mocks.root, "calm.wav"), "audio")
	mocks.selected = ""
	mocks.default = ""
	mocks.editable = true
	mocks.getMedia.mockResolvedValue({ filename: "calm.wav", displayName: "calm.wav", sizeBytes: 5, createdAt: 0 })
	mocks.load.mockImplementation(() =>
		Promise.resolve({ defaultBreathingPreset: mocks.default, workspace: "preserved" }),
	)
	mocks.save.mockResolvedValue(undefined)
	mocks.stop.mockResolvedValue(undefined)
	mocks.configure.mockResolvedValue(undefined)
	mocks.remove.mockResolvedValue(undefined)
})
afterEach(async () => {
	await rm(mocks.root, { recursive: true, force: true })
})
it("stops a deleted active variation and restores the remaining default", async () => {
	mocks.selected = "calm.wav"
	mocks.default = "other.wav"
	expect(await deleteMedia("breathing:calm.wav")).toBe(true)
	expect(mocks.save).not.toHaveBeenCalled()
	expect(mocks.stop).toHaveBeenCalledOnce()
	expect(mocks.remove).toHaveBeenCalledWith("calm.wav")
	expect(mocks.configure).toHaveBeenCalledWith(true)
	expect(mocks.stop.mock.invocationCallOrder[0]).toBeLessThan(mocks.remove.mock.invocationCallOrder[0])
})
it("removes a selected default without starting unrelated stopped audio", async () => {
	mocks.default = "calm.wav"
	await deleteMedia("breathing:calm.wav")
	expect(mocks.save).toHaveBeenCalledWith({ defaultBreathingPreset: "", workspace: "preserved" })
	expect(mocks.stop).not.toHaveBeenCalled()
	expect(mocks.configure).not.toHaveBeenCalled()
})
it("reports successful deletion even if the remaining default cannot play", async () => {
	mocks.selected = "calm.wav"
	mocks.configure.mockRejectedValueOnce(new Error("Output device unavailable"))
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
	try {
		expect(await deleteMedia("breathing:calm.wav")).toBe(true)
		expect(mocks.remove).toHaveBeenCalledWith("calm.wav")
		expect(log).toHaveBeenCalled()
	} finally {
		log.mockRestore()
	}
})
it("rejects mutations during generation before changing settings or playback", async () => {
	mocks.editable = false
	mocks.default = "calm.wav"
	mocks.selected = "calm.wav"
	await expect(deleteMedia("breathing:calm.wav")).rejects.toThrow("Generation busy")
	expect(mocks.save).not.toHaveBeenCalled()
	expect(mocks.stop).not.toHaveBeenCalled()
	expect(mocks.remove).not.toHaveBeenCalled()
})
it("renames preset labels without changing its identity or selection", async () => {
	mocks.rename.mockImplementation(() => {
		mocks.getMedia.mockResolvedValue({
			filename: "calm.wav",
			displayName: "Relaxed.wav",
			sizeBytes: 5,
			createdAt: 0,
		})
		return Promise.resolve({
			filename: "calm.wav",
			displayName: "Relaxed.wav",
			createdAt: "2026-10-09T00:00:00Z",
		})
	})
	expect(await renameMedia("breathing:calm.wav", "Relaxed.wav")).toMatchObject({
		id: "breathing:calm.wav",
		filename: "Relaxed.wav",
	})
	expect(mocks.stop).not.toHaveBeenCalled()
	expect(mocks.save).not.toHaveBeenCalled()
})
