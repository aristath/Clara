import { MediaInUseError } from "$lib/server/chat/media-deletion"
import { error, json, type RequestHandler } from "$lib/server/http-kit"
import {
	deleteMedia,
	getMedia,
	getMediaLibraryDetails,
	updateMedia,
	validMediaUpdate,
} from "$lib/server/chat/media-library"
import type { MediaUpdate } from "@clara/shared"
import { mediaResponse } from "$lib/server/chat/media-response"
import { open } from "node:fs/promises"
import { BreathingPresetBusyError } from "$lib/server/integrations/breathing-presets"

function checkId(id: string): void {
	if (id.startsWith("breathing:") && !/^breathing:[a-z0-9-]{1,100}\.wav$/.test(id)) error(404, "Media not found")
}

export const GET: RequestHandler = async ({ params, request, url }) => {
	checkId(params.id)
	const media = await getMedia(params.id)
	if (!media) error(404, "Media not found")
	if (url.searchParams.get("preview") === "1") {
		if (!/^(text\/|application\/(?:json|[^;]*\+json|xml|[^;]*\+xml))/i.test(media.asset.mimeType))
			error(415, "Text preview is unavailable for this file type")
		const file = await open(media.path, "r")
		try {
			const buffer = Buffer.alloc(64 * 1024)
			const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
			return json({
				text: buffer.subarray(0, bytesRead).toString("utf8"),
				truncated: (await file.stat()).size > bytesRead,
			})
		} finally {
			await file.close()
		}
	}
	return url.searchParams.get("meta") === "1"
		? json(await getMediaLibraryDetails(params.id))
		: mediaResponse(media.asset, media.path, request, url.searchParams.get("download") === "1")
}

export const PATCH: RequestHandler = async ({ params, request }) => {
	checkId(params.id)
	let update: MediaUpdate
	try {
		update = validMediaUpdate(await request.json())
	} catch (err) {
		error(400, err instanceof Error ? err.message : "Invalid media metadata")
	}
	let asset
	try {
		asset = await updateMedia(params.id, update)
	} catch (err) {
		if (err instanceof BreathingPresetBusyError || err instanceof MediaInUseError) error(409, err.message)
		throw err
	}
	if (!asset) error(404, "Media not found")
	return json(asset)
}

export const DELETE: RequestHandler = async ({ params }) => {
	checkId(params.id)
	try {
		if (!(await deleteMedia(params.id))) error(404, "Media not found")
	} catch (err) {
		if (err instanceof BreathingPresetBusyError || err instanceof MediaInUseError) error(409, err.message)
		throw err
	}
	return json({ ok: true })
}
