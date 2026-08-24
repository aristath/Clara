package clara.app.ui.screens

import clara.app.ui.model.int
import clara.app.ui.model.long
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

data class ArtifactItem(
	val id: String,
	val filename: String,
	val mimeType: String,
	val sizeBytes: Long,
	val width: Int?,
	val height: Int?,
	val source: String?,
	val createdAt: Long,
)

fun parseArtifacts(value: JsonElement?): List<ArtifactItem> =
	(value as? JsonArray)
		?.mapNotNull { element -> parseArtifact(element as? JsonObject) }
		.orEmpty()

fun parseArtifact(value: JsonObject?): ArtifactItem? {
	value ?: return null
	val id = value.string("id") ?: return null
	val filename = value.string("filename") ?: return null
	val mimeType = value.string("mimeType") ?: return null
	if (!mimeType.startsWith("image/")) return null
	val size = value.long("sizeBytes") ?: return null
	if (size < 0) return null
	return ArtifactItem(
		id = id,
		filename = filename,
		mimeType = mimeType,
		sizeBytes = size,
		width = value.int("width")?.takeIf { it > 0 },
		height = value.int("height")?.takeIf { it > 0 },
		source = value.string("source"),
		createdAt = value.long("createdAt") ?: 0,
	)
}

fun List<ArtifactItem>.filteredArtifacts(query: String): List<ArtifactItem> {
	val needle = query.trim()
	return if (needle.isEmpty()) this else filter { artifact ->
		artifact.filename.contains(needle, ignoreCase = true) ||
			artifact.source?.contains(needle, ignoreCase = true) == true ||
			artifact.mimeType.contains(needle, ignoreCase = true)
	}
}

fun ArtifactItem.canDecodePreview(maxPixels: Long = 40_000_000): Boolean {
	if (mimeType == "image/svg+xml") return false
	val width = width ?: return true
	val height = height ?: return true
	return width.toLong() * height.toLong() <= maxPixels
}

fun previewSampleSize(
	width: Int,
	height: Int,
	maxDimension: Int = 1024,
): Int {
	if (width <= 0 || height <= 0 || maxDimension <= 0) return 1
	var sample = 1
	while (width / (sample * 2) >= maxDimension || height / (sample * 2) >= maxDimension) sample *= 2
	return sample
}
