import { errorMessage } from "@clara/shared"
import { setDisplay } from "./client"

/** Generation owns this delivery; it does not require a separate model tool call. */
export async function displayGeneratedMedia(assetId: string, signal?: AbortSignal) {
	try {
		await setDisplay({ mode: "media", asset_id: assetId }, signal)
		return { ok: true } as const
	} catch (error) {
		return { ok: false, error: errorMessage(error) } as const
	}
}
