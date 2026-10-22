import { open } from "node:fs/promises"
import { Readable } from "node:stream"
import type { Asset } from "@clara/shared"
import { error } from "../http-kit"

/** Stream files and honor single byte ranges so audio/video seeking stays bounded. */
export async function mediaResponse(
	asset: Pick<Asset, "mimeType" | "filename">,
	path: string,
	request: Request,
	download = false,
): Promise<Response> {
	let file
	try {
		file = await open(path, "r")
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") error(404, "Asset file not found")
		throw err
	}
	try {
		const size = (await file.stat()).size
		const inline = /^(image\/(?!svg\+xml)|audio\/|video\/)/i.test(asset.mimeType)
		const headers = new Headers({
			"Content-Type": asset.mimeType,
			"Accept-Ranges": "bytes",
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
			"Content-Disposition": `${download || !inline ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(asset.filename).replace(/['()*]/g, (character) => "%" + character.charCodeAt(0).toString(16))}`,
		})
		const range = request.headers.get("range")
		let start = 0
		let end = size - 1
		if (range) {
			const match = /^bytes=(\d*)-(\d*)$/.exec(range)
			if (match && (match[1] || match[2])) {
				if (!match[1]) start = Math.max(0, size - Number(match[2]))
				else {
					start = Number(match[1])
					if (match[2]) end = Math.min(Number(match[2]), end)
				}
			}
			if (
				!match ||
				(!match[1] && !match[2]) ||
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(end) ||
				start > end ||
				start >= size ||
				(!match[1] && Number(match[2]) === 0)
			) {
				headers.set("Content-Range", `bytes */${size}`)
				await file.close()
				return new Response(null, { status: 416, headers })
			}
			headers.set("Content-Range", `bytes ${start}-${end}/${size}`)
		}
		headers.set("Content-Length", String(Math.max(0, end - start + 1)))
		if (!size) {
			await file.close()
			return new Response(null, { headers })
		}
		const stream = file.createReadStream({ start, end, autoClose: true })
		return new Response(Readable.toWeb(stream) as BodyInit, { status: range ? 206 : 200, headers })
	} catch (err) {
		await file.close()
		throw err
	}
}
