import type { Asset, MediaKind } from "@clara/shared"
export function mediaKind(asset: Asset): MediaKind {
	return asset.mimeType.startsWith("image/")
		? "image"
		: asset.mimeType.startsWith("audio/")
			? "audio"
			: asset.mimeType.startsWith("video/")
				? "video"
				: "other"
}
export function downloadUrl(asset: Asset) {
	return `${asset.url}?download=1`
}
export function mediaOriginLabel(asset: Asset) {
	return asset.origin === "clara-subconscious"
		? "Clara · subconscious"
		: asset.source === "tool"
			? "tool output"
			: (asset.source ?? "file")
}
export function mediaMarkdown(asset: Asset) {
	return `${mediaKind(asset) === "image" ? "!" : ""}[${asset.filename.replaceAll("[", "_").replaceAll("]", "_")}](${asset.url})`
}
export function mediaIsText(asset: Asset) {
	return /^(text\/|application\/(?:json|[^;]*\+json|xml|[^;]*\+xml))/i.test(asset.mimeType)
}
export const generationActive = (job: { status: string }) => ["queued", "running", "pending"].includes(job.status)
export const generationStatuses: Record<string, string> = {
	queued: "Queued",
	running: "Creating",
	pending: "Creating",
	succeeded: "Ready",
	failed: "Failed",
	cancelled: "Cancelled",
	unknown: "Outcome unknown",
}
