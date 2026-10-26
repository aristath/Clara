import { readFileSync } from "node:fs"
import { visibleMediaRecord, visibleMediaRecords } from "../../chat/media-catalog"
import { getAssetPath } from "../../chat/assets"
import { parseComicPlan, parseComicRequest } from "./spec"
import type { ComicRecord, ComicManifestScene } from "./store"

/** A published story is reusable from its media manifest, independent of its former job. */
export function publishedComic(id: string): ComicRecord | null {
	const direct = visibleMediaRecord(id)
	const visible =
		direct ??
		visibleMediaRecords().find(
			({ record }) => record.provenance?.tool === "generate_comic_strip" && record.provenance.job_id === id,
		)
	if (
		visible?.record.mimeType !== "application/vnd.clara.comic-strip+json" ||
		visible.record.provenance?.tool !== "generate_comic_strip"
	)
		return null
	const path = getAssetPath(visible.record.id)
	if (!path) return null
	const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
	if (value.schema !== "clara.comic-strip" || value.version !== 1 || !Array.isArray(value.scenes))
		throw new Error("Invalid saved comic manifest")
	return {
		id: typeof value.id === "string" ? value.id : id,
		asset_id: visible.record.id,
		status: "succeeded",
		version: 2,
		plan: parseComicPlan(value.recipe as Record<string, unknown>),
		request: value.request ? parseComicRequest(value.request as Record<string, unknown>) : undefined,
		scenes: value.scenes as ComicManifestScene[],
		tasks: [],
		completed_tasks: [],
		reviews: value.visual_reviews as ComicRecord["reviews"],
		profile: value.clara_profile as ComicRecord["profile"],
	}
}
