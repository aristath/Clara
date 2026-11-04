import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { existsSync, readdirSync, mkdirSync, writeFileSync } from "node:fs"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import runtime from "../core/runtime-config"
const originalImageStores = runtime.media.imageStores
const fixture = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return { ...actual, userDataDir: (userId = actual.currentUserId()) => join(fixture.root, userId) }
})
vi.mock("../core/settings", () => ({ loadSettings: vi.fn(), saveUserPreferences: vi.fn() }))
vi.mock("../integrations/breathing", () => ({ endBreathing: vi.fn(), configureDefaultBreathing: vi.fn() }))
vi.mock("../integrations/breathing-output", () => ({ breathingSelection: vi.fn() }))
vi.mock("../integrations/breathing-presets", () => ({
	breathingPresetDir: vi.fn(),
	listBreathingMediaFiles: () => Promise.resolve([]),
	getBreathingMediaFile: vi.fn(),
	deleteBreathingPreset: vi.fn(),
	updateBreathingMedia: vi.fn(),
	editBreathingPresets: vi.fn(),
}))
import { runWithUserContext, userDataDir } from "../core/users"
import { mediaCatalog } from "./media-catalog"
import {
	deleteAsset,
	getAsset,
	getAssetDataUrl,
	getAssetPath,
	getAssetWithSha256,
	listAssets,
	saveAssetBuffer,
} from "./assets"
import { deleteMedia, getMediaDetails, getMediaLibraryDetails, listMedia, updateMedia } from "./media-library"
import { stopMediaCleanup } from "./media-deletion"

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
)
let expressionId: string, ownId: string
let privateIds: string[]
beforeEach(async () => {
	fixture.root = await mkdtemp(join(tmpdir(), "clara-shared-media-"))
	runtime.media.imageStores = [join(fixture.root, "image-store")]
	privateIds = []
	ownId = await runWithUserContext(
		"user-1",
		async () => (await saveAssetBuffer(png, { filename: "own.png", mimeType: "image/png", source: "upload" })).id,
	)
	await runWithUserContext("clara", async () => {
		expressionId = (
			await saveAssetBuffer(png, {
				filename: "expression.png",
				mimeType: "image/png",
				source: "tool",
				provenance: {
					tool: "generate_image",
					prompt: "Expanded identity. A quiet garden. Watercolour.",
					session_id: "PRIVATE_SESSION",
					job_id: "PRIVATE_JOB",
					parameters: { prompt: "A quiet garden.", private_thought: "PRIVATE_THOUGHT" },
				},
			})
		).id
		for (const [filename, mimeType, source, tool] of [
			["reference.png", "image/png", "upload", "generate_image"],
			["private.txt", "text/plain", "tool", "generate_image"],
			["inspected.png", "image/png", "tool", "view_image"],
			["attached.png", "image/png", "tool", "attach_image"],
			["legacy.png", "image/png", "tool", ""],
		]) {
			privateIds.push(
				(
					await saveAssetBuffer(png, {
						filename,
						mimeType,
						source,
						...(tool ? { provenance: { tool, prompt: "PRIVATE_REFERENCE" } } : {}),
					})
				).id,
			)
		}
	})
})
afterEach(async () => {
	stopMediaCleanup()
	runtime.media.imageStores = originalImageStores
	vi.unstubAllGlobals()
	for (const user of ["user-1", "clara", "other"]) runWithUserContext(user, () => mediaCatalog().close())
	await rm(fixture.root, { recursive: true, force: true })
})

it("merges generated expressions before filtering and pagination without copying ownership", async () => {
	await runWithUserContext("user-1", async () => {
		const library = await listMedia({})
		expect(library.total).toBe(2)
		expect(library.items.find((item) => item.id === expressionId)).toMatchObject({
			origin: "clara-subconscious",
		})
		expect((await listMedia({ source: "generated", limit: 1 })).items.map((item) => item.id)).toEqual([
			expressionId,
		])
		expect((await listMedia({ source: "uploaded" })).items.map((item) => item.id)).toEqual([ownId])
		expect((await listMedia({ search: "expression", offset: 1 })).items).toEqual([])
		expect(mediaCatalog().get(expressionId)).toBeNull()
		expect(listAssets().map((item) => item.id)).toContain(expressionId)
		expect(getAssetPath(expressionId)).toContain(join("clara", "assets"))
		expect(getAssetWithSha256(expressionId)?.sha256).toHaveLength(64)
		expect(await getAssetDataUrl(expressionId)).toMatch(/^data:image\/png;base64,/)
	})
	expect(runWithUserContext("clara", () => getAsset(expressionId))).not.toHaveProperty("readOnly")
})

it("keeps private inputs, documents and other users outside the shared view", async () => {
	await runWithUserContext("user-1", async () => {
		for (const id of privateIds) {
			expect(getAsset(id)).toBeNull()
			expect(getAssetPath(id)).toBeNull()
			await expect(getAssetDataUrl(id)).rejects.toThrow("not found")
			expect(await updateMedia(id, { filename: "private.png" })).toBeNull()
			expect(await deleteMedia(id)).toBe(false)
		}
	})
	await runWithUserContext("other", async () => {
		expect((await listMedia({})).items).toEqual([])
		expect(getAsset(expressionId)).toBeNull()
		expect(await getMediaLibraryDetails(expressionId)).toBeNull()
		expect(await updateMedia(expressionId, { description: "Not mine" })).toBeNull()
		expect(await deleteMedia(expressionId)).toBe(false)
	})
})

it("shares requested and submitted prompts without private session, job or arbitrary provenance", async () => {
	await runWithUserContext("user-1", async () => {
		const details = await getMediaLibraryDetails(expressionId)
		expect(details).toMatchObject({
			requestedPrompt: "A quiet garden.",
			generationPrompt: "Expanded identity. A quiet garden. Watercolour.",
		})
		const toolDetails = await getMediaDetails(expressionId)
		expect(toolDetails).toMatchObject({
			session_id: null,
			job_id: null,
			generation_parameters: { prompt: "A quiet garden." },
		})
		expect(JSON.stringify([details, toolDetails])).not.toMatch(/PRIVATE_(SESSION|JOB|THOUGHT)/)
		expect(await getMediaLibraryDetails(ownId)).toMatchObject({ requestedPrompt: null, generationPrompt: null })
	})
	const original = runWithUserContext("clara", () => mediaCatalog().get(expressionId))
	expect(original?.provenance?.parameters?.private_thought).toBe("PRIVATE_THOUGHT")
})

it("edits shared media in the owner profile without copying it or exposing private provenance", async () => {
	await runWithUserContext("user-1", async () => {
		const update = {
			filename: "changed.png",
			description: "A quiet place",
			people: ["Clara"],
			tags: ["garden"],
		}
		expect(await updateMedia(expressionId, update)).toMatchObject({ ...update, origin: "clara-subconscious" })
		expect(mediaCatalog().get(expressionId)).toBeNull()
		expect(getAssetPath(expressionId)).toContain(join("clara", "assets"))
		expect(JSON.stringify(await getMediaLibraryDetails(expressionId))).not.toMatch(/PRIVATE_(SESSION|JOB|THOUGHT)/)
	})
	expect(runWithUserContext("clara", () => getAsset(expressionId))).toMatchObject({
		filename: "changed.png",
		description: "A quiet place",
		people: ["Clara"],
		tags: ["garden"],
	})
	expect(
		runWithUserContext("clara", () => mediaCatalog().get(expressionId)?.provenance?.parameters?.private_thought),
	).toBe("PRIVATE_THOUGHT")
})

it("deletes shared bytes and metadata from the owner profile and invalidates cached reads", async () => {
	const path = runWithUserContext("clara", () => getAssetPath(expressionId))!
	const metadata = runWithUserContext("clara", () => join(userDataDir(), "assets", expressionId + ".meta.json"))
	await runWithUserContext("user-1", async () => {
		await getAssetDataUrl(expressionId)
		expect(await deleteMedia(expressionId)).toBe(true)
		expect(getAsset(expressionId)).toBeNull()
		await expect(getAssetDataUrl(expressionId)).rejects.toThrow("not found")
		expect(getAsset(ownId)).not.toBeNull()
	})
	expect(existsSync(path)).toBe(false)
	expect(existsSync(metadata)).toBe(false)
	expect(runWithUserContext("clara", () => getAsset(expressionId))).toBeNull()
	for (const id of privateIds) expect(runWithUserContext("clara", () => getAsset(id))).not.toBeNull()
})

it("retains failed shared backend cleanup in Clara's profile for an owner-side retry", async () => {
	runWithUserContext("clara", () => {
		mediaCatalog().update(expressionId, {
			provenance: { tool: "generate_image", backend_job_id: "shared-cleanup" },
		})
	})
	const directory = runWithUserContext("clara", () => join(userDataDir(), "assets", ".deletions"))
	const folder = join(runtime.media.imageStores[0], "jobs", "shared-cleanup")
	mkdirSync(folder, { recursive: true })
	writeFileSync(join(folder, "job.json"), JSON.stringify({ status: "generating" }))
	await runWithUserContext("user-1", async () => {
		await expect(deleteMedia(expressionId)).rejects.toThrow("cleanup is pending")
		expect(getAsset(expressionId)).toBeNull()
	})
	expect(readdirSync(directory)).toEqual([expressionId + ".json"])
	writeFileSync(join(folder, "job.json"), JSON.stringify({ status: "completed" }))
	expect(await runWithUserContext("clara", () => deleteAsset(expressionId))).toBe(true)
	expect(readdirSync(directory)).toEqual([])
	expect(existsSync(folder)).toBe(false)
})

it("includes animations, audio and movies without relying on filenames", async () => {
	const ids = await runWithUserContext("clara", async () => {
		const saved = []
		for (const [tool, mimeType] of [
			["generate_video", "video/mp4"],
			["generate_speech", "audio/wav"],
			["media_stitch_videos", "video/mp4"],
			["edit_image", "image/png"],
		])
			saved.push(
				(await saveAssetBuffer(png, { filename: "expression", mimeType, source: "tool", provenance: { tool } }))
					.id,
			)
		return saved
	})
	await runWithUserContext("user-1", async () => {
		for (const id of ids) expect(getAsset(id)?.origin).toBe("clara-subconscious")
		expect((await listMedia({ kind: "video" })).items.map((item) => item.id).sort()).toEqual(
			[ids[0], ids[2]].sort(),
		)
	})
})

it("prefers an owned record over a shared id collision, including cached image reads", async () => {
	await runWithUserContext("user-1", async () => {
		await getAssetDataUrl(expressionId)
		await saveAssetBuffer(png, {
			id: expressionId,
			filename: "owned-collision.png",
			mimeType: "image/png",
		})
		expect(getAsset(expressionId)).toMatchObject({ filename: "owned-collision.png" })
		expect(getAsset(expressionId)).not.toHaveProperty("readOnly")
		expect(getAssetPath(expressionId)).toContain(join("user-1", "assets"))
		expect((await listMedia({})).items.filter((item) => item.id === expressionId)).toHaveLength(1)
		expect(await updateMedia(expressionId, { filename: "managed-own.png" })).toMatchObject({
			filename: "managed-own.png",
		})
		expect(runWithUserContext("clara", () => getAsset(expressionId)?.filename)).toBe("expression.png")
		expect(await deleteMedia(expressionId)).toBe(true)
		expect(runWithUserContext("clara", () => getAsset(expressionId))).not.toBeNull()
	})
})
