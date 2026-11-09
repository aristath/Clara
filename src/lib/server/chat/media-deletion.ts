import { mediaQuery } from "./media-engine"

export class MediaInUseError extends Error {
	readonly status = 409
}
export async function deleteMediaFiles(id: string, shared = false): Promise<boolean> {
	try {
		return await mediaQuery.async({ op: shared ? "delete-library" : "delete-files", id })
	} catch (error) {
		if ((error as { code?: string }).code === "MEDIA_IN_USE") throw new MediaInUseError((error as Error).message)
		throw error
	}
}

export function retryMediaDeletions(): Promise<void> {
	return mediaQuery.async({ op: "cleanup-retry" })
}
export function startMediaCleanup(): Promise<void> {
	return mediaQuery.async({ op: "cleanup-start" })
}
export function stopMediaCleanup(): Promise<void> {
	return mediaQuery.async({ op: "cleanup-stop" })
}
