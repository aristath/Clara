import { error, json } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { getAsset, getAssetPath } from "$lib/server/chat/assets"
import { mediaResponse } from "$lib/server/chat/media-response"

export const GET: RequestHandler = async ({ params, url, request }) => {
	const asset = getAsset(params.id)
	const path = getAssetPath(params.id)
	if (!asset || !path) error(404, "Asset not found")

	if (url.searchParams.get("meta") === "1") {
		return json(asset)
	}

	return mediaResponse(asset, path, request, url.searchParams.get("download") === "1")
}
