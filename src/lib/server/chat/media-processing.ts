import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { decodeGoReply } from "../core/go-engine"
import runtime from "../core/runtime-config"
import { openNativeProcess } from "../integrations/process-runtime"
import { mediaCatalog, mediaScope } from "./media-catalog"
import { MediaPublishedError } from "./media-records"
import { mediaQuery } from "./media-engine"

/** One private operation keeps codec work independent of catalogue queries. */
export async function processMedia<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted()
	const workspace = join(tmpdir(), "clara-media-" + randomUUID())
	const native = openNativeProcess<{ value?: T; error?: string; code?: string; errno?: number; published?: boolean }>(
		{ ...mediaScope(), ...request, workspace, ffmpeg: runtime.media.ffmpeg, ffprobe: runtime.media.ffprobe },
		"media",
		["--process"],
	)
	const abort = () => native.close()
	signal?.addEventListener("abort", abort, { once: true })
	let owned = false
	try {
		let result
		for await (const event of native.events) {
			if (event.type === "workspace" && event.data === workspace) owned = true
			if (event.type === "workspace-cleaned" && event.data === workspace) owned = false
			if (event.type === "result") result = event.result
		}
		if (!result)
			throw Object.assign(new Error("Media processing ended without a confirmed result"), {
				outcomeUnknown: true,
			})
		const value = decodeGoReply<T>(result)
		if (request.op === "extract-frame" || request.op === "stitch-videos") {
			// Keep metadata edits in the catalogue's serialized owner.
			mediaQuery({
				...mediaScope(),
				op: "classify-derived",
				id: request.op === "extract-frame" ? value : (value as { asset_id: string }).asset_id,
				ids: request.op === "extract-frame" ? [request.id] : request.ids,
			})
		}
		if (request.op !== "image-data-url") mediaCatalog().invalidate()
		return value
	} catch (error) {
		if ((error as { published?: boolean }).published) {
			mediaCatalog().invalidate()
			throw new MediaPublishedError(error)
		}
		if (signal?.aborted)
			throw Object.assign(new Error("The operation was aborted", { cause: error }), {
				name: "AbortError",
				code: "ABORT_ERR",
			})
		throw error
	} finally {
		signal?.removeEventListener("abort", abort)
		native.close()
		if (owned)
			await new Promise<void>((resolve) => {
				const cleanup = spawn(join(appRoot(), ".bin/media"), ["--cleanup-workspace", workspace], {
					stdio: "ignore",
				})
				cleanup.once("error", () => resolve())
				cleanup.once("close", (code) => {
					if (code !== 0) console.warn("Media temporary cleanup needs repair:", workspace)
					resolve()
				})
			})
	}
}
