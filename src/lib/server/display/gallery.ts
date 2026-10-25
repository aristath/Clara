import { visibleMediaRecords } from "../chat/media-catalog"
import { getAssetLocalPath } from "../chat/assets"
import { mediaResponse } from "../chat/media-response"
import { DEFAULT_USER_ID, runWithUserContext } from "../core/users"
import { json, error } from "../http-kit"
import { requireDisplayToken } from "./client"

/** The phone gets only outward artwork already visible in the main media library. */
export async function displayGallery(request: Request, url: URL): Promise<Response> {
	await requireDisplayToken(request)
	return runWithUserContext(DEFAULT_USER_ID, () => {
		const items = visibleMediaRecords()
			.filter(
				({ record }) =>
					record.mimeType.startsWith("image/") &&
					record.nsfw !== true &&
					(record.source === "generated" ||
						(record.source === "tool" &&
							((record.provenance?.tool?.startsWith("generate_") ?? false) ||
								record.provenance?.tool === "edit_image"))),
			)
			.sort((a, b) => b.record.createdAt - a.record.createdAt || a.record.id.localeCompare(b.record.id))
			.slice(0, 5)
			.map(({ record }) => ({ id: record.id, sha256: record.sha256, mimeType: record.mimeType }))
		const id = url.searchParams.get("asset_id")
		if (id !== null) {
			// Recheck membership and NSFW classification on every file request; the token
			// cannot fetch uploads, arbitrary files, private records or an old selection.
			const asset = items.find((item) => item.id === id)
			if (!asset) error(404, "Image is not in the current safe slideshow")
			return mediaResponse(
				{ mimeType: asset.mimeType, filename: "display-image" },
				getAssetLocalPath(id),
				request,
			)
		}
		return json({ items, interval_seconds: 10 }, { headers: { "cache-control": "no-store" } })
	})
}
