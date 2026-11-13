export function attachmentDetail(mimeType, sizeBytes) {
	return [mimeType, typeof sizeBytes === "number" ? formatBytes(sizeBytes) : ""].filter(Boolean).join(" · ")
}
function formatBytes(bytes) {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}
