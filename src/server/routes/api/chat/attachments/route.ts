import { randomUUID } from "node:crypto"
import { basename } from "node:path"
import { imagePartFromAsset, isTemporalVisualMimeType, type ExternalContextPart } from "@clara/shared"
import { saveUploadedAsset, UnsupportedImageFormatError } from "$lib/server/chat/assets"
import { createWorkspaceStreamFile, deleteWorkspacePath, mimeTypeFor } from "$lib/server/files/workspace"
import { error, json, type RequestEvent } from "$lib/server/http-kit"

const MAX_ATTACHMENT_BYTES = 512 * 1024 * 1024
const MAX_IMAGE_BYTES = 32 * 1024 * 1024
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i

export async function POST({ request }: RequestEvent) {
	const body = request.body
	if (!body) error(400, "file body is required")
	const filename = safeFilename(decodeFilename(request.headers.get("x-clara-filename")))
	const inferredMimeType = mimeTypeFor(filename)
	const declaredMimeType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
	const mimeType =
		inferredMimeType !== "application/octet-stream"
			? inferredMimeType
			: MIME_TYPE.test(declaredMimeType)
				? declaredMimeType
				: inferredMimeType
	const imageFamily = mimeType.startsWith("image/") || inferredMimeType.startsWith("image/")
	const temporalVisual = isTemporalVisualMimeType(mimeType) || isTemporalVisualMimeType(inferredMimeType)
	const image = imageFamily && !temporalVisual
	const maxBytes = imageFamily ? MAX_IMAGE_BYTES : MAX_ATTACHMENT_BYTES
	const advertisedBytes = Number(request.headers.get("content-length"))
	if (Number.isFinite(advertisedBytes) && advertisedBytes > maxBytes) {
		error(413, imageFamily ? "Image attachments may be up to 32 MiB" : "Attachments may be up to 512 MiB")
	}

	if (image) {
		try {
			const buffer = await readBoundedBody(body, MAX_IMAGE_BYTES)
			const file = new File([new Uint8Array(buffer)], filename, { type: mimeType })
			return json(imagePartFromAsset(await saveUploadedAsset(file)), { status: 201 })
		} catch (err) {
			if (err instanceof AttachmentTooLargeError) error(413, "Image attachments may be up to 32 MiB")
			if (err instanceof UnsupportedImageFormatError) error(err.status, err.message)
			throw err
		}
	}

	const directory = `Incoming/Web/${randomUUID()}`
	const path = `${directory}/${filename}`
	let sizeBytes = 0
	try {
		await createWorkspaceStreamFile(
			path,
			boundedBody(body, maxBytes, (size) => (sizeBytes = size)),
		)
	} catch (err) {
		await deleteWorkspacePath(directory).catch(() => undefined)
		if (err instanceof AttachmentTooLargeError)
			error(413, imageFamily ? "Image attachments may be up to 32 MiB" : "Attachments may be up to 512 MiB")
		throw err
	}
	const part: ExternalContextPart = {
		type: "external_context",
		source: "web_upload",
		label: filename,
		uri: `@/${path}`,
		mimeType,
		sizeBytes,
		text: `Attached ${mimeType} file available in Clara Files at @/${path}`,
		capturedAt: Date.now(),
		untrusted: true,
	}
	return json(part, { status: 201 })
}

class AttachmentTooLargeError extends Error {}

async function readBoundedBody(body: ReadableStream<Uint8Array>, limit: number): Promise<Buffer> {
	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of boundedBody(body, limit, (nextSize) => (size = nextSize))) {
		chunks.push(Buffer.from(chunk))
	}
	return Buffer.concat(chunks, size)
}

async function* boundedBody(
	body: ReadableStream<Uint8Array>,
	limit: number,
	onSize: (size: number) => void,
): AsyncGenerator<Uint8Array> {
	let size = 0
	for await (const chunk of body) {
		size += chunk.byteLength
		if (size > limit) throw new AttachmentTooLargeError()
		onSize(size)
		yield chunk
	}
}

function decodeFilename(value: string | null): string {
	if (!value) return "attachment"
	try {
		return decodeURIComponent(value)
	} catch {
		return value
	}
}

function safeFilename(value: string): string {
	const cleaned = Array.from(value ? value : "attachment", (character) => {
		const code = character.charCodeAt(0)
		return code < 32 || code === 127 ? "_" : character
	}).join("")
	const name = basename(cleaned).trim().slice(0, 240)
	return name && name !== "." && name !== ".." ? name : "attachment"
}
