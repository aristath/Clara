import { join } from "node:path"
import { existsSync, readdirSync, mkdirSync, writeFileSync, readFileSync, rmSync, lstatSync } from "node:fs"
import { afterEach, afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest"

import runtime from "../core/runtime-config"
const fixture = await vi.hoisted(async () => {
	const fs = await import("node:fs")
	const { tmpdir } = await import("node:os")
	const { join, resolve } = await import("node:path")
	const app = fs.mkdtempSync(join(tmpdir(), "clara-shared-app-"))
	fs.cpSync(resolve("data"), join(app, "data"), { recursive: true })
	for (const name of ["scripts", ".bin"]) fs.symlinkSync(resolve(name), join(app, name))
	return { app }
})
vi.mock("../core/app-root", () => ({ appRoot: () => fixture.app }))
import { runWithUserContext, userDataDir } from "../core/users"
import { mediaCatalog, mediaScope } from "./media-catalog"
import { mediaQuery } from "./media-engine"
import type {
	MediaLibraryDetails,
	MediaLibraryOptions,
	MediaLibraryPage,
} from "../../../../apps/clara-ui/src/browser/index.js"
import { nativeMediaJSON, updateNativeMedia as updateMedia } from "../../../server/media-http-test-support"
import {
	deleteAsset,
	getAsset,
	getAssetDataUrl,
	getAssetPath,
	getAssetWithSha256,
	listAssets,
	saveAssetBuffer,
} from "./assets"
const getMediaDetails = (id: string) => mediaQuery({ op: "asset-details", ...mediaScope(), id })
const getMediaLibraryDetails = (id: string) =>
	nativeMediaJSON<MediaLibraryDetails>("/api/media/" + encodeURIComponent(id) + "?meta=1")
const deleteMedia = (id: string) => deleteMediaFiles(id, true)
async function listMedia(options: MediaLibraryOptions): Promise<MediaLibraryPage> {
	const query = new URLSearchParams(Object.entries(options).map(([key, value]) => [key, String(value)]))
	return (await nativeMediaJSON<MediaLibraryPage>("/api/media?" + query.toString()))!
}
import { deleteMediaFiles, stopMediaCleanup } from "./media-deletion"

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
)
let expressionId: string, ownId: string
let privateIds: string[]
beforeEach(async () => {
	runtime.media.imageStores = [join(fixture.app, "image-store")]
	const path = join(fixture.app, "data/runtime.json")
	const config = JSON.parse(readFileSync(path, "utf8")) as typeof runtime
	config.media.imageStores = runtime.media.imageStores
	writeFileSync(path, JSON.stringify(config))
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
	await stopMediaCleanup()
	vi.unstubAllGlobals()
	for (const user of ["user-1", "clara", "other"]) runWithUserContext(user, () => mediaCatalog().close())
	for (const user of ["user-1", "clara"]) clearFiles(userDataDir(user))
	rmSync(join(fixture.app, "image-store"), { recursive: true, force: true })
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

it("shares resolved generator settings without private session, job or arbitrary provenance", async () => {
	await runWithUserContext("user-1", async () => {
		const details = await getMediaLibraryDetails(expressionId)
		expect(details?.generationRequest).toEqual({ prompt: "Expanded identity. A quiet garden. Watercolour." })
		const toolDetails = await getMediaDetails(expressionId)
		expect(toolDetails).toMatchObject({
			session_id: null,
			job_id: null,
			generation_parameters: { prompt: "A quiet garden." },
		})
		expect(JSON.stringify([details, toolDetails])).not.toMatch(/PRIVATE_(SESSION|JOB|THOUGHT)/)
		expect((await getMediaLibraryDetails(ownId))?.generationRequest).toBeNull()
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

function clearFiles(path: string) {
	if (!existsSync(path)) return
	const info = lstatSync(path)
	if (!info.isDirectory()) {
		rmSync(path)
		return
	}
	for (const name of readdirSync(path)) clearFiles(join(path, name))
}
beforeAll(async () => {
	const { CLARA_DIR } = await import("../core/paths")
	const { enableTestCoreEffects } = await import("../../../server/test-core-owner")
	await enableTestCoreEffects(CLARA_DIR)
})
afterAll(() => rmSync(fixture.app, { recursive: true, force: true }))
