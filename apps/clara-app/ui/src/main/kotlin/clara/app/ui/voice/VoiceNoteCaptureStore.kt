package clara.app.ui.voice

import android.content.Context
import android.net.Uri
import androidx.core.content.FileProvider
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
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

data class VoiceNote(
	override val id: String,
	override val file: File,
	val filename: String,
	val mimeType: String,
	val createdAt: Long,
	override val durationMs: Long,
	val sizeBytes: Long,
) : RecordedAudio

internal data class VoiceNoteTarget(
	val id: String,
	val partialFile: File,
	val createdAt: Long,
)

internal data class VoiceNoteRestoration(
	val note: VoiceNote?,
	val interruptedRecordingDiscarded: Boolean,
	val cleanupFailedId: String? = null,
)

/** Durable, single-draft storage for a locally recorded voice note. */
class VoiceNoteCaptureStore internal constructor(
	private val root: File,
	private val now: () -> Long = System::currentTimeMillis,
	private val deleteTree: (File) -> Boolean = File::deleteRecursively,
) {
	constructor(context: Context) : this(File(context.filesDir, DIRECTORY))

	@Synchronized
	internal fun prepare(): VoiceNoteTarget {
		val restored = restore()
		check(restored.note == null && restored.cleanupFailedId == null) { "A voice note is already waiting for review or deletion" }
		if (!root.mkdirs() && !root.isDirectory) error("Voice-note storage is unavailable")
		val id = UUID.randomUUID().toString()
		val directory = File(root, id)
		if (!directory.mkdirs()) error("Could not prepare voice-note storage")
		val createdAt = now()
		val partial = File(directory, PARTIAL_FILE)
		if (!partial.createNewFile()) error("Could not prepare voice-note audio")
		writeMetadata(directory, id, createdAt, status = STATUS_RECORDING)
		return VoiceNoteTarget(id, partial, createdAt)
	}

	@Synchronized
	internal fun finish(
		target: VoiceNoteTarget,
		durationMs: Long,
	): VoiceNote {
		val directory = checkedDirectory(target.id)
		check(target.partialFile.canonicalFile == File(directory, PARTIAL_FILE).canonicalFile) { "Invalid voice-note target" }
		check(target.partialFile.isFile && target.partialFile.length() > 0L) { "The recording contains no audio" }
		check(durationMs in MIN_DURATION_MS..MAX_DURATION_MS) { "The recording duration is invalid" }
		val destination = File(directory, AUDIO_FILE)
		moveAtomically(target.partialFile, destination)
		val note =
			VoiceNote(
				id = target.id,
				file = destination,
				filename = displayFilename(target.createdAt),
				mimeType = MIME_TYPE,
				createdAt = target.createdAt,
				durationMs = durationMs,
				sizeBytes = destination.length(),
			)
		writeMetadata(directory, note.id, note.createdAt, STATUS_READY, note.durationMs, note.filename)
		return note
	}

	@Synchronized
	internal fun restore(): VoiceNoteRestoration {
		if (!root.isDirectory) return VoiceNoteRestoration(null, false)
		var interrupted = false
		var cleanupFailedId: String? = null
		val pendingDeletionIds = processDeletionMarkers().also { cleanupFailedId = it.firstOrNull() }.toSet()
		val ready = mutableListOf<VoiceNote>()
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
			toReadyNote(directory, metadata)?.let(ready::add) ?: directory.deleteRecursively()
		}
		val latest = ready.maxByOrNull(VoiceNote::createdAt)
		ready.filterNot { it.id == latest?.id }.forEach { checkedDirectory(it.id).deleteRecursively() }
		return VoiceNoteRestoration(latest, interrupted, cleanupFailedId)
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
		note: VoiceNote,
	): Uri {
		check(restore().note?.id == note.id) { "Voice note is no longer available" }
		return FileProvider.getUriForFile(context, "${context.packageName}.files", note.file)
	}

	private fun checkedDirectory(id: String): File {
		check(ID.matches(id)) { "Invalid voice-note id" }
		val directory = File(root, id)
		check(directory.canonicalFile.parentFile == root.canonicalFile) { "Invalid voice-note path" }
		return directory
	}

	private fun toReadyNote(
		directory: File,
		metadata: Metadata,
	): VoiceNote? {
		if (metadata.status != STATUS_READY || metadata.durationMs !in MIN_DURATION_MS..MAX_DURATION_MS) return null
		val file = File(directory, AUDIO_FILE)
		if (!file.isFile || file.length() <= 0L || file.length() > MAX_FILE_BYTES) return null
		return VoiceNote(
			id = metadata.id,
			file = file,
			filename = metadata.filename ?: displayFilename(metadata.createdAt),
			mimeType = MIME_TYPE,
			createdAt = metadata.createdAt,
			durationMs = metadata.durationMs,
			sizeBytes = file.length(),
		)
	}

	private fun readMetadata(directory: File): Metadata? =
		runCatching {
			val value = Json.parseToJsonElement(File(directory, METADATA_FILE).readText()).let { it as JsonObject }
			val id = value.getValue("id").jsonPrimitive.content
			if (!ID.matches(id) || id != directory.name) return null
			Metadata(
				id = id,
				createdAt = value.getValue("createdAt").jsonPrimitive.long,
				status = value.getValue("status").jsonPrimitive.content,
				durationMs = value["durationMs"]?.jsonPrimitive?.long ?: 0L,
				filename = value["filename"]?.jsonPrimitive?.content,
			)
		}.getOrNull()

	private fun writeMetadata(
		directory: File,
		id: String,
		createdAt: Long,
		status: String,
		durationMs: Long? = null,
		filename: String? = null,
	) {
		val value = buildJsonObject {
			put("id", id)
			put("createdAt", createdAt)
			put("status", status)
			durationMs?.let { put("durationMs", it) }
			filename?.let { put("filename", it) }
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
		val filename: String?,
	)

	companion object {
		const val DIRECTORY = "voice-notes"
		const val MIME_TYPE = "audio/mp4"
		const val MAX_DURATION_MS = 30L * 60L * 1_000L
		const val MAX_FILE_BYTES = 64L * 1024L * 1024L
		internal const val MIN_DURATION_MS = 500L
		private const val PARTIAL_FILE = "recording.m4a.part"
		private const val AUDIO_FILE = "recording.m4a"
		private const val METADATA_FILE = "voice-note.json"
		private const val STATUS_RECORDING = "recording"
		private const val STATUS_READY = "ready"
		private const val DELETION_MARKER_PARTIAL_SUFFIX = ".part"
		private const val RETENTION_MS = 7L * 24L * 60L * 60L * 1_000L
		private val ID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)
		private val DELETION_MARKER = Regex("^\\.delete-(${ID.pattern.removePrefix("^").removeSuffix("$")})$", RegexOption.IGNORE_CASE)
		private val FILENAME_TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH-mm-ss")

		private fun displayFilename(createdAt: Long): String =
			"Voice note ${FILENAME_TIME.format(Instant.ofEpochMilli(createdAt).atZone(ZoneId.systemDefault()))}.m4a"
	}
}
