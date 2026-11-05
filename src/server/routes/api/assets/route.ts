import { error, json } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import {
	listAssets,
	saveUploadedAsset,
	saveAssetBuffer,
	validAssetFilename,
	UnsupportedImageFormatError,
} from "$lib/server/chat/assets"
import { mimeTypeFor } from "$lib/server/files/workspace"
import { boundedQueryInteger } from "$lib/server/http"

// eslint-disable-next-line @typescript-eslint/require-await -- kept async so a thrown validation error (boundedQueryInteger) surfaces as a rejected Promise rather than a synchronous throw, preserving the direct-call contract asserted by the route tests
export const GET: RequestHandler = async ({ url }) => {
	const limit = boundedQueryInteger(url.searchParams.get("limit"), "limit", 100, 1, 200)
	return json(listAssets(limit))
}

export const POST: RequestHandler = async ({ request }) => {
	const form = await request.formData()
	const file = form.get("file")
	const source = form.get("source")

	if (!(file instanceof File)) error(400, "file is required")
	let filename: string
	try {
		filename = validAssetFilename(file.name)
	} catch (err) {
		error(400, err instanceof Error ? err.message : "Invalid filename")
	}

	try {
		const inferred = await mimeTypeFor(filename)
		const origin = source === "camera" ? "camera" : "upload"
		const asset =
			file.type.startsWith("image/") || inferred.startsWith("image/")
				? await saveUploadedAsset(file, origin)
				: await saveAssetBuffer(Buffer.from(await file.arrayBuffer()), {
						filename,
						mimeType: inferred !== "application/octet-stream" ? inferred : file.type || inferred,
						source: origin,
					})
		return json(asset, { status: 201 })
	} catch (err) {
		if (err instanceof UnsupportedImageFormatError) error(err.status, err.message)
		throw err
	}
}
