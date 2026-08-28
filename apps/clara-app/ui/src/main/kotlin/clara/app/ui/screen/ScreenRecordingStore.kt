package clara.app.ui.screen

import android.content.Context
import android.net.Uri
import androidx.core.content.FileProvider
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID

data class ScreenRecording(
	val id: String,
	val file: File,
	val filename: String,
	val createdAt: Long,
	val durationMs: Long,
	val sizeBytes: Long,
	val width: Int,
	val height: Int,
) {
	val mimeType: String = ScreenRecordingStore.MIME_TYPE
}

internal data class ScreenRecordingTarget(
	val id: String,
	val partialFile: File,
	val createdAt: Long,
	val width: Int,
	val height: Int,
)

internal data class ScreenRecordingRestoration(
	val recording: ScreenRecording?,
	val interruptedRecordingDiscarded: Boolean,
	val cleanupFailedId: String? = null,
)

/** Durable single-draft storage; unfinished projections are never presented as valid video. */
internal class ScreenRecordingStore(
	private val root: File,
	private val now: () -> Long = System::currentTimeMillis,
	private val deleteTree: (File) -> Boolean = File::deleteRecursively,
) {
	constructor(context: Context) : this(File(context.filesDir, DIRECTORY))

	@Synchronized
	fun prepare(
		width: Int,
		height: Int,
	): ScreenRecordingTarget {
		check(width > 0 && height > 0 && width % 2 == 0 && height % 2 == 0) { "Invalid screen-recording dimensions" }
		val restored = restore()
		check(restored.recording == null && restored.cleanupFailedId == null) { "A screen recording is already waiting for review or deletion" }
		if (!root.mkdirs() && !root.isDirectory) error("Screen-recording storage is unavailable")
		val id = UUID.randomUUID().toString()
		val directory = File(root, id)
		if (!directory.mkdirs()) error("Could not prepare screen-recording storage")
		val createdAt = now()
		val partial = File(directory, PARTIAL_FILE)
		if (!partial.createNewFile()) error("Could not prepare screen-recording video")
		writeMetadata(directory, Metadata(id, createdAt, STATUS_RECORDING, 0, width, height, null))
		return ScreenRecordingTarget(id, partial, createdAt, width, height)
	}

	@Synchronized
	fun finish(
		target: ScreenRecordingTarget,
		durationMs: Long,
	): ScreenRecording {
		val directory = checkedDirectory(target.id)
		check(target.partialFile.canonicalFile == File(directory, PARTIAL_FILE).canonicalFile) { "Invalid screen-recording target" }
		check(target.partialFile.isFile && target.partialFile.length() > 0L) { "The recording contains no video" }
		check(durationMs in MIN_DURATION_MS..MAX_DURATION_MS) { "The recording duration is invalid" }
		check(target.partialFile.length() <= MAX_FILE_BYTES) { "The recording is too large" }
		val destination = File(directory, VIDEO_FILE)
		moveAtomically(target.partialFile, destination)
		val recording =
			ScreenRecording(
				id = target.id,
				file = destination,
				filename = displayFilename(target.createdAt),
				createdAt = target.createdAt,
				durationMs = durationMs,
				sizeBytes = destination.length(),
				width = target.width,
				height = target.height,
			)
		writeMetadata(
			directory,
			Metadata(recording.id, recording.createdAt, STATUS_READY, recording.durationMs, recording.width, recording.height, recording.filename),
		)
		return recording
	}

	@Synchronized
	fun restore(): ScreenRecordingRestoration {
		if (!root.isDirectory) return ScreenRecordingRestoration(null, false)
		var interrupted = false
		var cleanupFailedId: String? = null
		val pendingDeletionIds = processDeletionMarkers().also { cleanupFailedId = it.firstOrNull() }.toSet()
		val ready = mutableListOf<ScreenRecording>()
		root.listFiles()?.forEach { directory ->
			if (directory.name.endsWith(DELETION_MARKER_PARTIAL_SUFFIX)) {
				directory.delete()
				return@forEach
			}
			if (DELETION_MARKER.matches(directory.name)) return@forEach
			if (directory.name in pendingDeletionIds) return@forEach
			if (!directory.isDirectory || !ID.matches(directory.name)) {
				directory.deleteRecursively()
				return@forEach
			}
			val metadata = readMetadata(directory)
			if (metadata == null || now() - metadata.createdAt > RETENTION_MS) {
				directory.deleteRecursively()
				return@forEach
			}
			if (metadata.status == STATUS_RECORDING) {
				interrupted = true
				directory.deleteRecursively()
				return@forEach
			}
			toReadyRecording(directory, metadata)?.let(ready::add) ?: directory.deleteRecursively()
		}
		val latest = ready.maxByOrNull(ScreenRecording::createdAt)
		ready.filterNot { it.id == latest?.id }.forEach { checkedDirectory(it.id).deleteRecursively() }
		return ScreenRecordingRestoration(latest, interrupted, cleanupFailedId)
	}

	@Synchronized
	fun discard(id: String?): Boolean {
		if (id == null || !ID.matches(id)) return true
		val directory = checkedDirectory(id)
		if (!directory.exists()) return true
		if (!writeDeletionMarker(id)) return false
		if (!deleteTree(directory)) return false
		deletionMarker(id).delete()
		return true
	}

	private fun processDeletionMarkers(): List<String> {
		val failed = mutableListOf<String>()
		root.listFiles()?.forEach { marker ->
			val id = DELETION_MARKER.matchEntire(marker.name)?.groupValues?.get(1) ?: return@forEach
			val directory = checkedDirectory(id)
			if (!directory.exists() || deleteTree(directory)) marker.delete() else failed += id
		}
		return failed
	}

	private fun writeDeletionMarker(id: String): Boolean {
		val marker = deletionMarker(id)
		if (marker.isFile) return true
		val partial = File(root, marker.name + DELETION_MARKER_PARTIAL_SUFFIX)
		return runCatching {
			FileOutputStream(partial).use { output ->
				output.write(id.toByteArray(Charsets.UTF_8))
				output.fd.sync()
			}
			moveAtomically(partial, marker)
			true
		}.getOrDefault(false).also { partial.delete() }
	}

	private fun deletionMarker(id: String): File = File(root, ".delete-$id")

	fun contentUri(
		context: Context,
		recording: ScreenRecording,
	): Uri {
		check(restore().recording?.id == recording.id) { "Screen recording is no longer available" }
		return FileProvider.getUriForFile(context, "${context.packageName}.files", recording.file)
	}

	private fun toReadyRecording(
		directory: File,
		metadata: Metadata,
	): ScreenRecording? {
		if (
			metadata.status != STATUS_READY ||
			metadata.durationMs !in MIN_DURATION_MS..MAX_DURATION_MS ||
			metadata.width <= 0 || metadata.height <= 0
		) return null
		val file = File(directory, VIDEO_FILE)
		if (!file.isFile || file.length() <= 0L || file.length() > MAX_FILE_BYTES) return null
		return ScreenRecording(
			id = metadata.id,
			file = file,
			filename = metadata.filename ?: displayFilename(metadata.createdAt),
			createdAt = metadata.createdAt,
			durationMs = metadata.durationMs,
			sizeBytes = file.length(),
			width = metadata.width,
			height = metadata.height,
		)
	}

	private fun checkedDirectory(id: String): File {
		check(ID.matches(id)) { "Invalid screen-recording id" }
		val directory = File(root, id)
		check(directory.canonicalFile.parentFile == root.canonicalFile) { "Invalid screen-recording path" }
		return directory
	}

	private fun readMetadata(directory: File): Metadata? =
		runCatching {
			val value = Json.parseToJsonElement(File(directory, METADATA_FILE).readText()) as JsonObject
			val id = value.getValue("id").jsonPrimitive.content
			if (!ID.matches(id) || id != directory.name) return null
			Metadata(
				id = id,
				createdAt = value.getValue("createdAt").jsonPrimitive.long,
				status = value.getValue("status").jsonPrimitive.content,
				durationMs = value["durationMs"]?.jsonPrimitive?.long ?: 0,
				width = value.getValue("width").jsonPrimitive.int,
				height = value.getValue("height").jsonPrimitive.int,
				filename = value["filename"]?.jsonPrimitive?.content,
			)
		}.getOrNull()

	private fun writeMetadata(
		directory: File,
		metadata: Metadata,
	) {
		val value = buildJsonObject {
			put("id", metadata.id)
			put("createdAt", metadata.createdAt)
			put("status", metadata.status)
			put("durationMs", metadata.durationMs)
			put("width", metadata.width)
			put("height", metadata.height)
			metadata.filename?.let { put("filename", it) }
		}
		val temporary = File(directory, "$METADATA_FILE.part")
		val destination = File(directory, METADATA_FILE)
		try {
			FileOutputStream(temporary).use { output ->
				output.write(value.toString().toByteArray(Charsets.UTF_8))
				output.fd.sync()
			}
			moveAtomically(temporary, destination)
		} finally {
			temporary.delete()
		}
	}

	private fun moveAtomically(source: File, destination: File) {
		runCatching {
			Files.move(source.toPath(), destination.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
		}.getOrElse {
			Files.move(source.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING)
		}
	}

	private data class Metadata(
		val id: String,
		val createdAt: Long,
		val status: String,
		val durationMs: Long,
		val width: Int,
		val height: Int,
		val filename: String?,
	)

	companion object {
		const val DIRECTORY = "screen-recordings"
		const val MIME_TYPE = "video/mp4"
		const val MAX_DURATION_MS = 30L * 60L * 1_000L
		const val MAX_FILE_BYTES = 480L * 1024L * 1024L
		const val MIN_DURATION_MS = 750L
		private const val PARTIAL_FILE = "recording.mp4.part"
		private const val VIDEO_FILE = "recording.mp4"
		private const val METADATA_FILE = "screen-recording.json"
		private const val STATUS_RECORDING = "recording"
		private const val STATUS_READY = "ready"
		private const val DELETION_MARKER_PARTIAL_SUFFIX = ".part"
		private const val RETENTION_MS = 7L * 24L * 60L * 60L * 1_000L
		private val ID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)
		private val DELETION_MARKER = Regex("^\\.delete-(${ID.pattern.removePrefix("^").removeSuffix("$")})$", RegexOption.IGNORE_CASE)
		private val FILENAME_TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH-mm-ss")

		private fun displayFilename(createdAt: Long): String =
			"Screen recording ${FILENAME_TIME.format(Instant.ofEpochMilli(createdAt).atZone(ZoneId.systemDefault()))}.mp4"
	}
}

internal data class RecordingDimensions(
	val width: Int,
	val height: Int,
)

internal fun recordingDimensions(
	width: Int,
	height: Int,
	maxLongEdge: Int = 1_920,
): RecordingDimensions {
	require(width > 0 && height > 0 && maxLongEdge >= 2)
	val scale = minOf(1.0, maxLongEdge.toDouble() / maxOf(width, height))
	fun even(value: Int): Int = (value.coerceAtLeast(2) / 2) * 2
	return RecordingDimensions(even((width * scale).toInt()), even((height * scale).toInt()))
}
