import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { boundedQueryInteger } from "$lib/server/http"
import { listMedia, mediaLabels } from "$lib/server/chat/media-library"
import type { MediaLibraryOptions } from "@clara/shared"

export const GET: RequestHandler = async ({ url }) => {
	const kind = url.searchParams.get("kind") ?? "all"
	const source = url.searchParams.get("source") ?? "all"
	const nsfw = url.searchParams.get("nsfw")
	if (nsfw !== null && nsfw !== "true" && nsfw !== "false") error(400, "Invalid NSFW filter")
	const search = url.searchParams.get("search") ?? ""
	if (!["all", "image", "audio", "video", "other"].includes(kind)) error(400, "Invalid media type")
	if (!["all", "generated", "uploaded"].includes(source)) error(400, "Invalid media source")
	if (search.length > 255) error(400, "Search must be at most 255 characters")
	let tags: string[], people: string[], keywords: string[]
	try {
		tags = mediaLabels(url.searchParams.getAll("tags"), "tags")
		people = mediaLabels(url.searchParams.getAll("people"), "people")
		keywords = mediaLabels(url.searchParams.getAll("keywords"), "keywords")
	} catch (cause) {
		error(400, cause instanceof Error ? cause.message : "Invalid media labels")
	}
	return json(
		await listMedia({
			nsfw: nsfw === null ? undefined : nsfw === "true",
			kind: kind as MediaLibraryOptions["kind"],
			source: source as MediaLibraryOptions["source"],
			search,
			tags,
			people,
			keywords,
			limit: boundedQueryInteger(url.searchParams.get("limit"), "limit", keywords.length ? 10 : 48, 1, 200),
			offset: boundedQueryInteger(url.searchParams.get("offset"), "offset", 0, 0, 1_000_000),
		}),
	)
}
