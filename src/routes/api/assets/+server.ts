import { error, json } from "@sveltejs/kit"
import type { RequestHandler } from "./$types"
import { listAssets, saveUploadedAsset, UnsupportedImageFormatError } from "$lib/server/chat/assets"

export const GET: RequestHandler = async ({ url }) => {
	const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 100) || 100))
	return json(listAssets(limit))
}

export const POST: RequestHandler = async ({ request }) => {
	const form = await request.formData()
	const file = form.get("file")
	const source = form.get("source")

	if (!(file instanceof File)) error(400, "file is required")
	if (!file.type.startsWith("image/")) error(400, "Only image uploads are supported")

	try {
		const asset = await saveUploadedAsset(file, source === "camera" ? "camera" : "upload")
		return json(asset, { status: 201 })
	} catch (err) {
		if (err instanceof UnsupportedImageFormatError) error(err.status, err.message)
		throw err
	}
}
