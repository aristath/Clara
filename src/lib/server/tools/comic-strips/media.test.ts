import { createHash } from "node:crypto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { compileComic, publishComic } from "./media"
import { parseComicPlan } from "./spec"
import { getAsset, getAssetLocalPath, getAssetWithSha256, saveAssetBuffer } from "../../chat/assets"
import type { ComicRecord } from "./store"
import { resolve } from "node:path"

vi.mock("../../chat/assets", () => ({
	getAsset: vi.fn(),
	getAssetLocalPath: vi.fn(),
	getAssetWithSha256: vi.fn(),
	saveAssetBuffer: vi.fn(),
}))
beforeEach(() => {
	vi.mocked(getAssetLocalPath).mockReturnValue(resolve("data/video/clara-reference.webp"))
	vi.mocked(getAsset).mockImplementation((id) => ({
		id,
		filename: "ref.webp",
		mimeType: "image/webp",
		sizeBytes: 100,
		url: `/api/assets/${id}`,
		width: 1024,
		height: 608,
	}))
	vi.mocked(getAssetWithSha256).mockReturnValue(null)
	vi.mocked(saveAssetBuffer).mockImplementation((_bytes, options) =>
		Promise.resolve({
			id: options.id!,
			filename: options.filename,
			mimeType: options.mimeType,
			url: `/api/assets/${options.id!}`,
		} as Awaited<ReturnType<typeof saveAssetBuffer>>),
	)
})
afterEach(() => vi.resetAllMocks())
it("applies Clara's snapshot identity and reference to pictures and animations", async () => {
	const compiled = await compileComic(
		parseComicPlan({
			title: "Garden",
			style: "Warm afternoon light",
			setting: "Future nightclub and bathroom; a cat joins later",
			scenes: [
				{
					id: "one",
					type: "picture",
					character: "clara",
					prompt: "She holds a glass in the Corinth garden",
					caption: "A quiet moment",
				},
				{
					id: "two",
					type: "animation",
					character: "clara",
					prompt: "She gently taps the glass",
					include_audio: false,
					narration: { text: "Listen.", instructions: "Speak softly." },
				},
			],
		}),
	)
	expect(compiled.tasks.map((task) => task.tool)).toEqual(["edit_image", "generate_video", "generate_speech"])
	expect(compiled.tasks[0].args.instruction).toContain("long auburn")
	expect(compiled.tasks[0].args.instruction).toContain("Corinth garden")
	expect(compiled.tasks[0].args.instruction).not.toContain("Future nightclub")
	expect(compiled.tasks[0].args.instruction).not.toContain("<Picture 1>")
	expect(compiled.tasks[0].args.instruction).toContain("<image1>")
	expect(compiled.tasks[1].args).toMatchObject({
		include_audio: false,
		duration_seconds: 4,
		reference_image: expect.any(String) as unknown,
	})
	expect(compiled.tasks[2].args).toMatchObject({ voice: "Sohee", instructions: "Speak softly." })
	expect(compiled.scenes[0]).toMatchObject({ caption: "A quiet moment", advance: "manual" })
	expect(compiled.profile).toMatchObject({ version: 2 })
	expect(saveAssetBuffer).toHaveBeenCalledOnce()
	expect(compiled.tasks[0].args.instruction).not.toContain("A quiet moment")
})
it("reuses owned pictures without inference and refuses assets with a mismatched media type", async () => {
	const input = { title: "Saved", scenes: [{ id: "one", type: "picture", asset_id: "saved", duration_seconds: 2 }] }
	const plan = parseComicPlan(input)
	expect(parseComicPlan(JSON.parse(JSON.stringify(plan)) as Record<string, unknown>)).toEqual(plan)
	const compiled = await compileComic(plan)
	expect(compiled.tasks).toEqual([])
	expect(compiled.scenes).toEqual([
		{ id: "one", type: "picture", asset_id: "saved", duration_seconds: 2, advance: "duration" },
	])
	vi.mocked(getAsset).mockReturnValue(null)
	await expect(compileComic(plan)).rejects.toThrow("owned picture")
})
it("publishes the same manifest once across a completion restart", async () => {
	const compiled = await compileComic(
		parseComicPlan({ title: "Saved", scenes: [{ id: "one", type: "picture", asset_id: "saved" }] }),
	)
	const record: ComicRecord = { ...compiled, id: "strip", asset_id: "manifest", status: "generating" }
	const first = await publishComic(record)
	const bytes = vi.mocked(saveAssetBuffer).mock.calls[0][0]
	const json = JSON.parse(bytes.toString()) as { schema: string; scenes: unknown[]; recipe: unknown }
	expect(json).toMatchObject({
		schema: "clara.comic-strip",
		scenes: [{ asset_id: "saved" }],
		recipe: { title: "Saved" },
	})
	vi.mocked(getAssetWithSha256).mockReturnValue({
		...getAsset(record.asset_id)!,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	})
	expect(await publishComic({ ...record, status: "succeeded" })).toEqual(first)
	expect(saveAssetBuffer).toHaveBeenCalledOnce()
})
