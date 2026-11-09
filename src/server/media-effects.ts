// Physical playback, preset editing and codec admission remain with this host
// until M3-M5. Media policy and catalogue publication belong to Go Core.
import { isHttpError } from "$lib/server/http-kit"
import { responseFromThrown } from "./route-adapter"

export async function mediaEffect(action: string, args: Record<string, unknown>, request: Request): Promise<Response> {
	if (action === "streamSpeech") {
		const { speechMediaResponse } = await import("$lib/server/integrations/speech-http")
		try {
			return await speechMediaResponse(String(args.id), request)
		} catch (error) {
			return responseFromThrown(isHttpError(error) ? error : { status: 500, body: "Internal Server Error" }, true)
		}
	}
	try {
		let result: unknown
		if (action === "mediaBreathing" && (args.op === "list" || args.op === "get")) {
			const presets = await import("$lib/server/integrations/breathing-presets")
			result =
				args.op === "list"
					? await presets.listBreathingMediaFiles()
					: await presets.getBreathingMediaFile(String(args.id).slice("breathing:".length))
			return Response.json({ value: result })
		}
		if (action === "mediaProcessing") {
			const { processMedia } = await import("$lib/server/chat/media-processing")
			result = await processMedia(args, request.signal)
		} else {
			const media = await import("$lib/server/chat/media-library")
			result =
				action === "mediaBreathing" && args.op === "delete"
					? await media.deleteMedia(String(args.id))
					: await media.updateMedia(String(args.id), args.value)
		}
		return Response.json({ value: { result } })
	} catch (error) {
		return Response.json({
			value: {
				error: error instanceof Error ? error.message : String(error),
				code: (error as { code?: string }).code,
				errno: (error as { errno?: number }).errno,
				status:
					(error as { code?: string }).code === "UNSUPPORTED_IMAGE_FORMAT"
						? 415
						: ((error as { status?: number }).status ?? 500),
			},
		})
	}
}
