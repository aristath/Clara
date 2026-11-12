// The remaining data-only processing adapter uses Core's existing media owner.

export async function mediaEffect(args: Record<string, unknown>, request: Request): Promise<Response> {
	try {
		const { processMedia } = await import("$lib/server/chat/media-processing")
		const result = await processMedia(args, request.signal)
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
