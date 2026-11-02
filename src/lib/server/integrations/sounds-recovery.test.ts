import { beforeEach, afterEach, it, expect, vi } from "vitest"
import { validateSoundSequence, type SoundCatalog } from "@clara/shared"
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
	rmSync,
	symlinkSync,
	renameSync,
	existsSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
const fixture = vi.hoisted(() => ({
	root: "",
	user: "user-1",
	mode: "",
	publications: 0,
	completedPublications: 0,
	savedRecord: "",
	cleanupAttempts: 0,
	renderPlans: [] as string[],
	renderedPath: "",
	ready: (): void => undefined,
	release: (): void => undefined,
}))
vi.mock("../core/app-root", () => ({ appRoot: () => fixture.root }))
vi.mock("../core/users", () => ({
	userDataDir: () => join(fixture.root, "users", fixture.user),
	currentUserId: () => fixture.user,
}))
vi.mock("./audio-output", () => ({ playAudioFile: vi.fn().mockResolvedValue(undefined) }))
vi.mock("./breathing", () => ({
	startSoundLoop: vi.fn(),
	restoreDefaultBreathing: vi.fn(),
	refreshDefaultSoundBreathing: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("../core/go-engine.ts", async (original) => {
	const actual = await original<typeof import("../core/go-engine.ts")>()
	return {
		...actual,
		createGoQuery: (...args: Parameters<typeof actual.createGoQuery>) => {
			const query = actual.createGoQuery(...args)
			if (!args[0]().endsWith("/sounds")) return query
			const originalQueryAsync = query.async.bind(query)
			return Object.assign(query, {
				async: async <T>(input: Record<string, unknown>): Promise<T> => {
					const mode = fixture.mode
					if (input.op === "discard-performance") fixture.cleanupAttempts++
					const apply = input.op === "publish" || input.op === "render-file"
					if (input.op === "publish") fixture.publications++
					if (input.op === "render-file") fixture.renderPlans.push(JSON.stringify(input.plan))
					const consume =
						apply ||
						(input.op === "prepare-save" && mode === "lost-prepare") ||
						(input.op === "discard-performance" && mode === "lost-cleanup")
					if (consume) fixture.mode = ""
					if (input.op === "publish" && mode === "before")
						return { error: "Unpublished test failure", errno: -28, retryable: true } as T
					const result = await originalQueryAsync<T>(input)
					if (input.op === "publish") fixture.completedPublications++
					if (input.op === "publish" && mode === "lost-with-observation") {
						const path = join(fixture.root, "users", fixture.user, "sound-library.json")
						fixture.savedRecord = readFileSync(path, "utf8")
						await loadSoundCatalog()
						rmSync(path)
						throw new actual.GoTransportError("Lost reply after another read observed publication")
					}
					if (input.op === "publish" && mode === "after")
						return { ...result, error: "Directory flush failed", published: true, retryable: true }
					if (
						(input.op === "publish" && mode === "lost-publish") ||
						(input.op === "prepare-save" && mode === "lost-prepare") ||
						(input.op === "render-file" && mode === "lost-render") ||
						(input.op === "discard-performance" && mode === "lost-cleanup")
					)
						throw new actual.GoTransportError("Simulated lost native reply")
					if (input.op === "render-file")
						fixture.renderedPath = (result as { result: { path: string } }).result.path
					if (input.op === "render-file" && mode === "hold-render") {
						fixture.ready()
						await new Promise<void>((resolve) => {
							fixture.release = resolve
						})
					}
					return result
				},
			})
		},
	}
})
import { loadSoundCatalog, saveSoundCatalog, soundCatalogContext } from "./sound-library"
import { playSoundSequence } from "./sound-renderer"
import { playAudioFile } from "./audio-output"
import { refreshDefaultSoundBreathing } from "./breathing"
import { PUT } from "../../../server/routes/api/audio/sounds/route"
beforeEach(() => {
	fixture.root = mkdtempSync(join(tmpdir(), "sound-recovery-"))
	fixture.user = "user-1"
	fixture.mode = ""
	fixture.publications = 0
	fixture.completedPublications = 0
	fixture.cleanupAttempts = 0
	fixture.savedRecord = ""
	fixture.renderPlans = []
	fixture.renderedPath = ""
	vi.clearAllMocks()
	mkdirSync(join(fixture.root, "data/female-sounds/expressions"), { recursive: true })
	for (const name of ["v1-laugh-short-01.opus", "v1-laugh-short-02.opus"])
		copyFileSync(
			resolve("data/female-sounds/expressions", name),
			join(fixture.root, "data/female-sounds/expressions", name),
		)
	symlinkSync(resolve(".bin"), join(fixture.root, ".bin"))
	symlinkSync(resolve("scripts"), join(fixture.root, "scripts"))
})
afterEach(() => rmSync(fixture.root, { recursive: true, force: true }))
async function draft() {
	const value = await loadSoundCatalog()
	for (const r of value.recordings) {
		r.name = "laugh"
		r.enabled = true
	}
	return value
}
it.each(["lost-prepare", "lost-publish"])(
	"recovers %s without duplicating catalog publication effects",
	async (mode) => {
		const value = await draft()
		fixture.mode = mode
		const result = await PUT({
			request: new Request("http://local/api/audio/sounds", { method: "PUT", body: JSON.stringify(value) }),
		} as Parameters<typeof PUT>[0])
		expect(result.status).toBe(200)
		expect(await loadSoundCatalog()).toEqual(await result.json())
		expect(refreshDefaultSoundBreathing).toHaveBeenCalledTimes(1)
		expect(fixture.publications).toBe(mode === "lost-publish" ? 2 : 1)
	},
)
it("reconciles an applied catalog before reporting its final flush failure", async () => {
	const value = await draft()
	fixture.mode = "after"
	await expect(
		PUT({
			request: new Request("http://local/api/audio/sounds", { method: "PUT", body: JSON.stringify(value) }),
		} as Parameters<typeof PUT>[0]),
	).rejects.toMatchObject({ status: 500 })
	expect((await loadSoundCatalog()).recordings[0].name).toBe("laugh")
	expect(refreshDefaultSoundBreathing).toHaveBeenCalledTimes(1)
})
it("does not reconcile an unpublished failure and permits a later save", async () => {
	const value = await draft()
	fixture.mode = "before"
	await expect(saveSoundCatalog(value)).rejects.toThrow("Unpublished")
	expect(refreshDefaultSoundBreathing).not.toHaveBeenCalled()
	expect(existsSync(join(fixture.root, "users/user-1/sound-library.json"))).toBe(false)
	await saveSoundCatalog(value)
})
it("retries a retained rendering plan and plays only once after a lost file reply", async () => {
	const value = await draft()
	fixture.mode = "lost-render"
	await playSoundSequence("laugh laugh", undefined, { catalog: value })
	expect(playAudioFile).toHaveBeenCalledTimes(1)
	expect(fixture.renderPlans).toHaveLength(2)
	expect(fixture.renderPlans[0]).toBe(fixture.renderPlans[1])
	const path = vi.mocked(playAudioFile).mock.calls[0][0]
	expect(existsSync(path)).toBe(false)
})
it("cancels after preparation without playing or retaining the published file", async () => {
	const value = await draft()
	const controller = new AbortController()
	const ready = new Promise<void>((resolve) => {
		fixture.ready = resolve
	})
	fixture.mode = "hold-render"
	const pending = playSoundSequence("laugh", controller.signal, { catalog: value })
	const rejected = expect(pending).rejects.toThrow()
	await ready
	controller.abort()
	fixture.release()
	await rejected
	expect(playAudioFile).not.toHaveBeenCalled()
	expect(existsSync(fixture.renderedPath)).toBe(false)
	await playSoundSequence("laugh", undefined, { catalog: value })
})
it("keeps unavailable records unavailable across native-independent requests", async () => {
	await saveSoundCatalog(await draft())
	const path = join(fixture.root, "users/user-1/sound-library.json")
	rmSync(path)
	expect(() => soundCatalogContext()).toThrow("unavailable")
})
it("retains the original library identity through replacement and restoration", async () => {
	await loadSoundCatalog()
	const library = join(fixture.root, "data/female-sounds")
	renameSync(library, library + "-retained")
	mkdirSync(library)
	await expect(loadSoundCatalog()).rejects.toThrow("directory changed")
	rmSync(library, { recursive: true })
	renameSync(library + "-retained", library)
	expect((await loadSoundCatalog()).recordings).toHaveLength(2)
})
it("captures profile ownership and input values before asynchronous preparation", async () => {
	const userOne = await draft()
	const other = structuredClone(userOne)
	other.recordings[0].description = "other"
	const first = saveSoundCatalog(userOne)
	userOne.recordings[0].description = "later edit"
	fixture.user = "other"
	const second = saveSoundCatalog(other)
	await Promise.all([first, second])
	expect((await loadSoundCatalog()).recordings[0].description).toBe("other")
	fixture.user = "user-1"
	expect((await loadSoundCatalog()).recordings[0].description).toBe("")
})
it("retains unknown catalog metadata during a normal editor roundtrip", async () => {
	await saveSoundCatalog(await draft())
	const path = join(fixture.root, "users/user-1/sound-library.json")
	const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
	raw.future = { keep: false }
	writeFileSync(path, JSON.stringify(raw))
	await saveSoundCatalog(await loadSoundCatalog())
	expect((JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>).future).toEqual({ keep: false })
})

it("does not weaken a newer observation when retrying an old first-save plan", async () => {
	const value = await draft()
	fixture.mode = "lost-with-observation"
	let settled = false
	const pending = saveSoundCatalog(value).then((result) => {
		settled = true
		return result
	})
	const path = join(fixture.root, "users/user-1/sound-library.json")
	try {
		await expect.poll(() => fixture.completedPublications).toBeGreaterThanOrEqual(2)
		expect(existsSync(path)).toBe(false)
		expect(settled).toBe(false)
	} finally {
		writeFileSync(path, fixture.savedRecord)
		await pending
	}
	expect((await loadSoundCatalog()).recordings[0].name).toBe("laugh")
})

it("finishes lost cleanup replies without replaying audio", async () => {
	const value = await draft()
	vi.mocked(playAudioFile).mockImplementationOnce(() => {
		fixture.mode = "lost-cleanup"
		return Promise.resolve()
	})
	await playSoundSequence("laugh", undefined, { catalog: value })
	expect(playAudioFile).toHaveBeenCalledTimes(1)
	expect(fixture.cleanupAttempts).toBe(2)
	expect(existsSync(fixture.renderedPath)).toBe(false)
})

// Read as JSON at runtime: the predecessor includes lone surrogates which are
// valid JSON/JavaScript strings but cannot pass through Vite's JSON transformer.
it("keeps browser validation aligned with all applicable frozen predecessor cases", () => {
	const predecessor = JSON.parse(readFileSync("packages/sounds/testdata/predecessor.json", "utf8")) as {
		cases: {
			request: {
				op: string
				sequence: string
				catalog: Pick<SoundCatalog, "recordings" | "presets">
				includeDisabled?: boolean
			}
			error?: string
		}[]
	}
	let checked = 0
	for (const { request, error } of predecessor.cases) {
		if (request.op !== "resolve" || error === "Invalid sound selection") continue
		const validate = () => validateSoundSequence(request.sequence, request.catalog, request)
		if (error) expect(validate).toThrow(error)
		else expect(validate).not.toThrow()
		checked++
	}
	expect(checked).toBe(203)
})
