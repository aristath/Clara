import { expect, it } from "vitest"
import { saveAssetBuffer } from "../../chat/assets"
import { runWithUserContext } from "../../core/users"
import { publishedComic } from "./published"
it("reuses an owned published manifest without any completed job ledger", async () => {
	const manifest = {
		schema: "clara.comic-strip",
		version: 1,
		id: "retired-strip",
		recipe: { title: "Garden", scenes: [{ id: "one", type: "picture", prompt: "An olive tree" }] },
		request: { story: "A tree grows." },
		scenes: [{ id: "one", type: "picture", asset_id: "scene" }],
		visual_reviews: { one: { accepted: true, asset_id: "scene", reason: "Matches" } },
	}
	const asset = await runWithUserContext("user-1", () =>
		saveAssetBuffer(Buffer.from(JSON.stringify(manifest)), {
			filename: "comic-strip.json",
			mimeType: "application/vnd.clara.comic-strip+json",
			source: "tool",
			provenance: { tool: "generate_comic_strip", job_id: "retired-strip" },
		}),
	)
	for (const id of [asset.id, "retired-strip"])
		expect(runWithUserContext("user-1", () => publishedComic(id))).toMatchObject({
			id: "retired-strip",
			asset_id: asset.id,
			plan: { title: "Garden" },
			scenes: [{ asset_id: "scene" }],
			request: { story: "A tree grows." },
		})
	expect(runWithUserContext("other", () => publishedComic(asset.id))).toBeNull()
	expect(runWithUserContext("other", () => publishedComic("retired-strip"))).toBeNull()
})
