import { error, json } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { readFile } from "node:fs/promises"
import { getAsset, getAssetPath } from "$lib/server/chat/assets"

export const GET: RequestHandler = async ({ params, url }) => {
	const asset = getAsset(params.id)
	const path = getAssetPath(params.id)
	if (!asset || !path) error(404, "Asset not found")

	if (url.searchParams.get("meta") === "1") {
		return json(asset)
	}

	const body = await readFile(path)
	return new Response(body, {
		headers: {
			"Content-Type": asset.mimeType,
			"Content-Length": String(asset.sizeBytes),
			"Cache-Control": "private, max-age=31536000, immutable",
		},
	})
}
