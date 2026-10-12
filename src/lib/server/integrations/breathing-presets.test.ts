import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
	listBreathingMediaFiles,
	deleteBreathingPreset,
	renameBreathingPreset,
	editBreathingPresets,
	breathingPresetDir,
	getBreathingPreset,
	listBreathingPresets,
	validateBreathingWav,
} from "./breathing-presets"

const mocks = vi.hoisted(() => ({
	root: "",
	user: "user-1",
	run: vi.fn<
		(
			command: string,
			args: string[],
			options: { env: NodeJS.ProcessEnv },
		) => Promise<{ stdout: string; stderr: string }>
	>(),
}))
vi.mock("../core/users", () => ({ userDataDir: () => join(mocks.root, mocks.user) }))
vi.mock("node:child_process", () => ({
	execFile: Object.assign(
		() => {
			throw new Error("Use promise mock")
		},
		{ [Symbol.for("nodejs.util.promisify.custom")]: mocks.run },
	),
}))

function wav(seconds = 15): Buffer {
	const bytes = Buffer.alloc(96000 * seconds + 44)
	bytes.write("RIFF")
	bytes.writeUInt32LE(bytes.length - 8, 4)
	bytes.write("WAVEfmt ", 8)
	bytes.writeUInt32LE(16, 16)
	bytes.writeUInt16LE(1, 20)
	bytes.writeUInt16LE(1, 22)
	bytes.writeUInt32LE(48000, 24)
	bytes.writeUInt32LE(96000, 28)
	bytes.writeUInt16LE(2, 32)
	bytes.writeUInt16LE(16, 34)
	bytes.write("data", 36)
	bytes.writeUInt32LE(bytes.length - 44, 40)
	bytes.writeInt16LE(500, 500)
	return bytes
}

async function generate(_command: string, args: string[]) {
	const output = args[args.indexOf("--output") + 1]
	await writeFile(output, wav())
	await writeFile(
		`${output}.json`,
		JSON.stringify({
			modelRevision: "pinned-revision",
			adapter: "slow_breathing",
			prompt: "Effective breathing instruction",
		}),
	)
	return { stdout: "", stderr: "" }
}

beforeEach(async () => {
	mocks.root = await mkdtemp(join(tmpdir(), "clara-breathing-test-"))
	mocks.user = "user-1"
	const runtime = join(mocks.root, "runtime")
	await mkdir(runtime)
	vi.stubEnv("CLARA_BREATHING_ROOT", runtime)
	mocks.run.mockReset().mockImplementation(generate)
})
afterEach(async () => {
	await rm(mocks.root, { recursive: true, force: true })
	vi.unstubAllEnvs()
})

describe("breathing preset cache", () => {
	it("generates once and reuses normalized descriptions even when cycle preferences change", async () => {
		const first = await getBreathingPreset("calm slow breathing", 3, undefined, {
			jobId: "first-job",
			sessionId: "chat",
		})
		expect(first.cached).toBe(false)
		expect(first.preset).toMatchObject({
			jobId: "first-job",
			sessionId: "chat",
			prompt: "Effective breathing instruction",
		})
		expect(first.preset.filename).toBe("calm-slow-breathing.wav")
		const second = await getBreathingPreset("  CALM   slow breathing  ", 2, undefined, { jobId: "second-job" })
		expect(second).toMatchObject({ cached: true, preset: first.preset })
		expect(mocks.run).toHaveBeenCalledTimes(1)
		expect(mocks.run.mock.calls[0][2].env).toMatchObject({ CUDA_VISIBLE_DEVICES: "", HF_HUB_OFFLINE: "1" })
		expect(await listBreathingPresets()).toEqual([first.preset])
		expect((await listBreathingMediaFiles())[0].provenance).toMatchObject({
			prompt: "Effective breathing instruction",
			job_id: "first-job",
			session_id: "chat",
		})
	})
	it("keeps slug collisions separate and never turns descriptions into paths", async () => {
		const first = await getBreathingPreset("calm slow breathing")
		const second = await getBreathingPreset("calm/slow breathing")
		expect(second.preset.filename).not.toBe(first.preset.filename)
		const third = await getBreathingPreset("../../quiet")
		expect(dirname(third.path)).toBe(breathingPresetDir())
		expect(await getBreathingPreset("calm/slow breathing")).toMatchObject({ cached: true, preset: second.preset })
	})
	it("isolates users' presets", async () => {
		await getBreathingPreset("calm slow breathing")
		mocks.user = "other"
		expect(await listBreathingPresets()).toEqual([])
		expect((await getBreathingPreset("calm slow breathing")).cached).toBe(false)
		expect(mocks.run).toHaveBeenCalledTimes(2)
	})
	it("does not regenerate corrupted or symlinked cached audio", async () => {
		const first = await getBreathingPreset("calm slow breathing")
		await writeFile(first.path, "invalid")
		await expect(getBreathingPreset("calm slow breathing")).rejects.toThrow(/Invalid breathing preset WAV/)
		expect(mocks.run).toHaveBeenCalledTimes(1)
		await rm(first.path)
		const outside = join(mocks.root, "outside.wav")
		await writeFile(outside, wav())
		await symlink(outside, first.path)
		await expect(getBreathingPreset("calm slow breathing")).rejects.toThrow()
		expect(mocks.run).toHaveBeenCalledTimes(1)
	})
	it("cleans a failed generation without publishing a cache entry and permits retry", async () => {
		mocks.run.mockRejectedValueOnce(new Error("CPU worker failed"))
		await expect(getBreathingPreset("slow breathing")).rejects.toThrow("CPU worker failed")
		expect(await readdir(breathingPresetDir())).toEqual([])
		expect(await readdir(join(mocks.root, "runtime"))).toEqual([])
		expect((await getBreathingPreset("slow breathing")).cached).toBe(false)
	})
	it("preserves another process's generation lock while allowing cache hits", async () => {
		await getBreathingPreset("slow breathing")
		const lock = join(mocks.root, "runtime", "generation.lock")
		await writeFile(lock, "external owner")
		await expect(getBreathingPreset("heavy breathing")).rejects.toThrow(/worker lock/)
		expect(await readFile(lock, "utf8")).toBe("external owner")
		expect((await getBreathingPreset("slow breathing")).cached).toBe(true)
		expect(mocks.run).toHaveBeenCalledTimes(1)
	})
	it("does not overwrite audio whose metadata is missing", async () => {
		const first = await getBreathingPreset("slow breathing")
		await rm(first.path.replace(/\.wav$/, ".json"))
		await expect(getBreathingPreset("slow breathing")).rejects.toThrow(/no metadata/)
		expect(await readFile(first.path)).toEqual(wav())
		expect(mocks.run).toHaveBeenCalledTimes(1)
	})
	it("refuses overlapping expensive generations and honors cancellation before starting", async () => {
		let release!: () => void
		mocks.run.mockImplementationOnce(async (command, args) => {
			await new Promise<void>((resolve) => {
				release = resolve
			})
			return generate(command, args)
		})
		const first = getBreathingPreset("slow breathing")
		await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(1))
		await expect(getBreathingPreset("heavy breathing")).rejects.toThrow(/being generated/)
		release()
		await first
		await expect(getBreathingPreset("heavy breathing", 3, AbortSignal.abort())).rejects.toThrow()
		expect(mocks.run).toHaveBeenCalledTimes(1)
	})
	it("rejects invalid cycles and silence without spawning or caching", async () => {
		await expect(getBreathingPreset("slow breathing", 1.5)).rejects.toThrow(/cycles/)
		expect(mocks.run).not.toHaveBeenCalled()
		const silence = wav()
		silence.fill(0, 44)
		expect(() => validateBreathingWav(silence)).toThrow(/audible/)
		mocks.run.mockImplementationOnce(async (_command, args) => {
			await writeFile(args[args.indexOf("--output") + 1], silence)
			return { stdout: "", stderr: "" }
		})
		await expect(getBreathingPreset("slow breathing")).rejects.toThrow(/audible/)
		expect(await listBreathingPresets()).toEqual([])
	})
	it("commits matching metadata only after the generated audio has been validated", async () => {
		const preset = await getBreathingPreset("slow breathing")
		const metadata = JSON.parse(await readFile(preset.path.replace(/\.wav$/, ".json"), "utf8")) as {
			durationSeconds: number
		}
		expect(metadata.durationSeconds).toBe(15)
		expect(await readdir(breathingPresetDir())).toEqual(["slow-breathing.json", "slow-breathing.wav"])
	})
	it("upgrades a valid short preset and retains it when generation fails", async () => {
		const first = await getBreathingPreset("slow breathing")
		const metadataPath = first.path.replace(/\.wav$/, ".json")
		const oldPreset = { ...first.preset, durationSeconds: 3 }
		await writeFile(first.path, wav(3))
		await writeFile(metadataPath, JSON.stringify(oldPreset))
		mocks.run.mockRejectedValueOnce(new Error("generation failed"))
		await expect(getBreathingPreset("slow breathing")).rejects.toThrow(/generation failed/)
		expect(await readFile(first.path)).toEqual(wav(3))
		expect(JSON.parse(await readFile(metadataPath, "utf8"))).toEqual(oldPreset)
		const upgraded = await getBreathingPreset("slow breathing")
		expect(upgraded).toMatchObject({
			cached: false,
			preset: { filename: first.preset.filename, durationSeconds: 15 },
		})
		expect((await getBreathingPreset("slow breathing")).cached).toBe(true)
		expect(mocks.run).toHaveBeenCalledTimes(3)
	})
	it("rejects worker output shorter than 15 seconds without publishing it", async () => {
		mocks.run.mockImplementationOnce(async (_command, args) => {
			await writeFile(args[args.indexOf("--output") + 1], wav(14))
			return { stdout: "", stderr: "" }
		})
		await expect(getBreathingPreset("slow breathing")).rejects.toThrow(/15–120 seconds/)
		expect(await listBreathingPresets()).toEqual([])
	})
})

describe("breathing media inventory", () => {
	it("lists and deletes incomplete presets without decoding their audio", async () => {
		await mkdir(breathingPresetDir(), { recursive: true })
		await writeFile(join(breathingPresetDir(), "broken.wav"), "partial audio")
		await writeFile(join(breathingPresetDir(), "broken.json"), "invalid metadata")
		const files = await listBreathingMediaFiles()
		expect(files).toEqual([
			expect.objectContaining({ filename: "broken.wav", displayName: "broken.wav", sizeBytes: 13 }),
		])
		await renameBreathingPreset("broken.wav", "Incomplete.wav")
		expect((await listBreathingMediaFiles())[0].displayName).toBe("Incomplete.wav")
		expect(await readFile(join(breathingPresetDir(), "broken.json"), "utf8")).toBe("invalid metadata")
		await deleteBreathingPreset("broken.wav")
		expect(await listBreathingMediaFiles()).toEqual([])
		expect(await readdir(breathingPresetDir())).toEqual([])
	})
	it("blocks generation during edits and editing during generation", async () => {
		await editBreathingPresets(async () => {
			await expect(getBreathingPreset("calm")).rejects.toThrow("preset edit")
		})
		let finish!: () => void
		const gate = new Promise<void>((resolve) => {
			finish = resolve
		})
		mocks.run.mockImplementation(async (command, args) => {
			await gate
			return generate(command, args)
		})
		const pending = getBreathingPreset("calm")
		try {
			await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledOnce())
			await expect(editBreathingPresets(() => Promise.resolve())).rejects.toThrow("generation to complete")
		} finally {
			finish()
			await pending
		}
	})
})
