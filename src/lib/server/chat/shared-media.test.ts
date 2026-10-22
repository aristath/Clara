import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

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
import { runWithUserContext } from "../core/users"
import { mediaCatalog } from "./media-catalog"
import {
	deleteAsset,
	getAsset,
	getAssetDataUrl,
	getAssetPath,
	getAssetWithSha256,
	listAssets,
	saveAssetBuffer,
	savePipeUploadedAsset,
} from "./assets"
import { deleteMedia, getMediaDetails, getMediaLibraryDetails, listMedia, updateMedia } from "./media-library"

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
)
let expressionId: string, ownId: string
let privateIds: string[]
beforeEach(async () => {
	fixture.root = await mkdtemp(join(tmpdir(), "clara-shared-media-"))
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
	for (const user of ["user-1", "clara", "other"]) runWithUserContext(user, () => mediaCatalog().close())
	await rm(fixture.root, { recursive: true, force: true })
})

it("merges generated expressions before filtering and pagination without copying ownership", async () => {
	await runWithUserContext("user-1", async () => {
		const library = await listMedia({})
		expect(library.total).toBe(2)
		expect(library.items.find((item) => item.id === expressionId)).toMatchObject({
			origin: "clara-subconscious",
			readOnly: true,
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
	expect(runWithUserContext("clara", () => getAsset(expressionId)?.readOnly)).toBeUndefined()
})

it("keeps private inputs, documents and other users outside the shared view", async () => {
	await runWithUserContext("user-1", async () => {
		for (const id of privateIds) {
			expect(getAsset(id)).toBeNull()
			expect(getAssetPath(id)).toBeNull()
			await expect(getAssetDataUrl(id)).rejects.toThrow("not found")
		}
	})
	await runWithUserContext("other", async () => {
		expect((await listMedia({})).items).toEqual([])
		expect(getAsset(expressionId)).toBeNull()
		expect(await getMediaLibraryDetails(expressionId)).toBeNull()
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

it("keeps shared media mutations in the owner profile and invalidates cached read access after deletion", async () => {
	await runWithUserContext("user-1", async () => {
		await getAssetDataUrl(expressionId)
		expect(await updateMedia(expressionId, { filename: "changed.png" })).toBeNull()
		expect(await deleteMedia(expressionId)).toBe(false)
	})
	expect(runWithUserContext("clara", () => getAsset(expressionId)?.filename)).toBe("expression.png")
	await runWithUserContext("clara", () => deleteAsset(expressionId))
	await runWithUserContext("user-1", async () => {
		expect(getAsset(expressionId)).toBeNull()
		await expect(getAssetDataUrl(expressionId)).rejects.toThrow("not found")
	})
})

it("includes animations, audio and comic expressions without relying on filenames", async () => {
	const ids = await runWithUserContext("clara", async () => {
		const saved = []
		for (const [tool, mimeType] of [
			["generate_clara_animation", "video/mp4"],
			["generate_speech", "audio/wav"],
			["generate_comic_strip", "application/vnd.clara.comic-strip+json"],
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
		expect((await listMedia({ kind: "video" })).items.map((item) => item.id)).toEqual([ids[0]])
	})
})

it("prefers an owned record over a shared id collision, including cached image reads", async () => {
	await runWithUserContext("user-1", async () => {
		await getAssetDataUrl(expressionId)
		await savePipeUploadedAsset(png, {
			uploadId: expressionId,
			filename: "owned-collision.png",
			mimeType: "image/png",
		})
		expect(getAsset(expressionId)).toMatchObject({ filename: "owned-collision.png" })
		expect(getAsset(expressionId)?.readOnly).toBeUndefined()
		expect(getAssetPath(expressionId)).toContain(join("user-1", "assets"))
		expect((await listMedia({})).items.filter((item) => item.id === expressionId)).toHaveLength(1)
	})
})

it("shows the original comic story without exposing unrelated planning metadata", async () => {
	const comic = await runWithUserContext("clara", () =>
		saveAssetBuffer(Buffer.from("{}"), {
			filename: "story.json",
			mimeType: "application/vnd.clara.comic-strip+json",
			source: "tool",
			provenance: {
				tool: "generate_comic_strip",
				parameters: { request: { story: "A walk through the garden." }, private_thought: "PRIVATE_THOUGHT" },
			},
		}),
	)
	await runWithUserContext("user-1", async () => {
		const details = await getMediaLibraryDetails(comic.id)
		expect(details).toMatchObject({ requestedPrompt: "A walk through the garden.", generationPrompt: null })
		expect(JSON.stringify(details)).not.toContain("PRIVATE_THOUGHT")
	})
})
