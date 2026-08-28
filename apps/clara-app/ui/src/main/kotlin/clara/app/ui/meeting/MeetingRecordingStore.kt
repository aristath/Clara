package clara.app.ui.meeting

import android.content.Context
import android.net.Uri
import androidx.core.content.FileProvider
import clara.app.ui.voice.RecordedAudio
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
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

data class MeetingRecording(
	override val id: String,
	override val file: File,
	val title: String,
	val filename: String,
	val mimeType: String,
	val createdAt: Long,
	override val durationMs: Long,
	val sizeBytes: Long,
) : RecordedAudio

internal data class MeetingRecordingTarget(
	val id: String,
	val title: String,
	val createdAt: Long,
)

internal data class MeetingSegmentTarget(
	val meeting: MeetingRecordingTarget,
	val index: Int,
	val partialFile: File,
)

internal data class MeetingSegment(
	val index: Int,
	val file: File,
	val durationMs: Long,
	val sizeBytes: Long,
)

internal data class RecoverableMeeting(
	val target: MeetingRecordingTarget,
	val segments: List<MeetingSegment>,
) {
	val durationMs: Long = segments.sumOf(MeetingSegment::durationMs)
	val sizeBytes: Long = segments.sumOf(MeetingSegment::sizeBytes)
}

internal data class MeetingRestoration(
	val recording: MeetingRecording?,
	val recoverable: RecoverableMeeting?,
	val interruptedDraftDiscarded: Boolean,
	val cleanupFailedId: String? = null,
)

/** Durable private storage for one visible meeting recording or review draft. */
internal class MeetingRecordingStore(
	private val root: File,
	private val now: () -> Long = System::currentTimeMillis,
	private val deleteTree: (File) -> Boolean = File::deleteRecursively,
) {
	constructor(context: Context) : this(File(context.filesDir, DIRECTORY))

	@Synchronized
	fun prepare(title: String): MeetingRecordingTarget {
		val restored = restore()
		check(restored.recording == null && restored.recoverable == null && restored.cleanupFailedId == null) {
			"A meeting recording is already waiting for review or deletion"
		}
		if (!root.mkdirs() && !root.isDirectory) error("Meeting-recording storage is unavailable")
		val id = UUID.randomUUID().toString()
		val directory = File(root, id)
		if (!directory.mkdirs()) error("Could not prepare meeting-recording storage")
		val createdAt = now()
		val target = MeetingRecordingTarget(id, reviewedTitle(title, createdAt), createdAt)
		writeMetadata(directory, Metadata(target.id, target.title, target.createdAt, STATUS_RECORDING, emptyList()))
		return target
	}

	@Synchronized
	fun prepareSegment(target: MeetingRecordingTarget): MeetingSegmentTarget {
		val directory = checkedDirectory(target.id)
		val metadata = requireTarget(directory, target)
		check(metadata.status == STATUS_RECORDING) { "Meeting recording is not active" }
		check(metadata.segments.sumOf(SegmentMetadata::durationMs) < MAX_DURATION_MS) { "Meeting duration limit reached" }
		directory.listFiles()?.filter { it.name.endsWith(PARTIAL_SUFFIX) }?.forEach(File::delete)
		val index = (metadata.segments.maxOfOrNull(SegmentMetadata::index) ?: -1) + 1
		val partial = File(directory, segmentFilename(index) + PARTIAL_SUFFIX)
		if (!partial.createNewFile()) error("Could not prepare meeting audio")
		return MeetingSegmentTarget(target, index, partial)
	}

	@Synchronized
	fun finishSegment(
		target: MeetingSegmentTarget,
		durationMs: Long,
	): MeetingSegment {
		val directory = checkedDirectory(target.meeting.id)
		val metadata = requireTarget(directory, target.meeting)
		check(metadata.status == STATUS_RECORDING) { "Meeting recording is not active" }
		val expected = File(directory, segmentFilename(target.index) + PARTIAL_SUFFIX)
		check(target.partialFile.canonicalFile == expected.canonicalFile) { "Invalid meeting segment target" }
		check(target.partialFile.isFile && target.partialFile.length() > 0L) { "The segment contains no audio" }
		check(durationMs in MIN_SEGMENT_MS..SEGMENT_DURATION_MS + SEGMENT_DURATION_TOLERANCE_MS) { "The segment duration is invalid" }
		check(metadata.segments.none { it.index == target.index }) { "Meeting segment already exists" }
		check(metadata.segments.sumOf(SegmentMetadata::durationMs) + durationMs <= MAX_DURATION_MS) { "Meeting duration limit reached" }
		check(metadata.segments.sumOf(SegmentMetadata::sizeBytes) + target.partialFile.length() <= MAX_FILE_BYTES) { "Meeting size limit reached" }
		val checkpoint = SegmentMetadata(target.index, durationMs, target.partialFile.length())
		writeCheckpoint(directory, checkpoint)
		val destination = File(directory, segmentFilename(target.index))
		moveAtomically(target.partialFile, destination)
		val segment = MeetingSegment(target.index, destination, durationMs, destination.length())
		writeMetadata(
			directory,
			metadata.copy(
				segments =
					(metadata.segments + SegmentMetadata(segment.index, segment.durationMs, segment.sizeBytes))
						.sortedBy(SegmentMetadata::index),
			),
		)
		checkpointFile(directory, target.index).delete()
		return segment
	}

	@Synchronized
	fun discardPartial(target: MeetingSegmentTarget?) {
		if (target == null) return
		runCatching { target.partialFile.delete() }
	}

	@Synchronized
	fun beginFinalization(target: MeetingRecordingTarget): RecoverableMeeting {
		val directory = checkedDirectory(target.id)
		val metadata = requireTarget(directory, target)
		val meeting = recoverable(directory, metadata) ?: error("The meeting contains too little audio")
		writeMetadata(directory, metadata.copy(status = STATUS_FINALIZING))
		return meeting
	}

	@Synchronized
	fun publish(
		target: MeetingRecordingTarget,
		mergedPartial: File,
	): MeetingRecording {
		val directory = checkedDirectory(target.id)
		val metadata = requireTarget(directory, target)
		check(metadata.status == STATUS_FINALIZING) { "Meeting recording is not ready to publish" }
		val recoverable = recoverable(directory, metadata) ?: error("The meeting contains too little audio")
		check(mergedPartial.canonicalFile == File(directory, MERGED_PARTIAL_FILE).canonicalFile) { "Invalid merged meeting target" }
		check(mergedPartial.isFile && mergedPartial.length() > 0L && mergedPartial.length() <= MAX_FILE_BYTES) { "Merged meeting audio is invalid" }
		val destination = File(directory, AUDIO_FILE)
		moveAtomically(mergedPartial, destination)
		val recording =
			MeetingRecording(
				id = target.id,
				file = destination,
				title = metadata.title,
				filename = displayFilename(metadata.title),
				mimeType = MIME_TYPE,
				createdAt = metadata.createdAt,
				durationMs = recoverable.durationMs,
				sizeBytes = destination.length(),
			)
		writeMetadata(
			directory,
			metadata.copy(
				status = STATUS_READY,
				durationMs = recording.durationMs,
				filename = recording.filename,
				segments = emptyList(),
			),
		)
		recoverable.segments.forEach { it.file.delete() }
		return recording
	}

	@Synchronized
	fun mergedPartial(target: MeetingRecordingTarget): File = File(checkedDirectory(target.id), MERGED_PARTIAL_FILE)

	@Synchronized
	fun rename(
		recording: MeetingRecording,
		title: String,
	): MeetingRecording {
		val directory = checkedDirectory(recording.id)
		val metadata = readMetadata(directory) ?: error("Meeting recording is no longer available")
		check(metadata.status == STATUS_READY) { "Meeting recording is no longer available" }
		val reviewed = reviewedTitle(title, metadata.createdAt)
		val renamed = recording.copy(title = reviewed, filename = displayFilename(reviewed))
		writeMetadata(directory, metadata.copy(title = reviewed, filename = renamed.filename))
		return renamed
	}

	@Synchronized
	fun restore(): MeetingRestoration {
		if (!root.isDirectory) return MeetingRestoration(null, null, false)
		var interrupted = false
		var cleanupFailedId: String? = null
		val pendingDeletionIds = processDeletionMarkers().also { cleanupFailedId = it.firstOrNull() }.toSet()
		val candidates = mutableListOf<Candidate>()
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
			var metadata = readMetadata(directory)
			if (metadata == null || now() - metadata.createdAt > RETENTION_MS || metadata.createdAt > now() + CLOCK_SKEW_MS) {
				directory.deleteRecursively()
				return@forEach
			}
			metadata = recoverCheckpoints(directory, metadata)
			if (metadata == null) {
				directory.deleteRecursively()
				return@forEach
			}
			directory.listFiles()?.filter { it.name.endsWith(PARTIAL_SUFFIX) || it.name == MERGED_PARTIAL_FILE }?.forEach(File::delete)
			when (metadata.status) {
				STATUS_READY ->
					toReadyRecording(directory, metadata)?.let { recording ->
						directory.listFiles()?.filter { it.name.startsWith(SEGMENT_PREFIX) }?.forEach(File::delete)
						candidates += Candidate.Ready(recording)
					} ?: directory.deleteRecursively()
				STATUS_RECORDING, STATUS_FINALIZING -> {
					val recoverable = recoverable(directory, metadata)
					if (recoverable == null) {
						interrupted = true
						directory.deleteRecursively()
					} else {
						candidates += Candidate.Recoverable(recoverable)
					}
				}
				else -> directory.deleteRecursively()
			}
		}
		val latest = candidates.maxByOrNull(Candidate::createdAt)
		candidates.filterNot { it.id == latest?.id }.forEach { checkedDirectory(it.id).deleteRecursively() }
		return MeetingRestoration(
			recording = (latest as? Candidate.Ready)?.recording,
			recoverable = (latest as? Candidate.Recoverable)?.meeting,
			interruptedDraftDiscarded = interrupted,
			cleanupFailedId = cleanupFailedId,
		)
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
		recording: MeetingRecording,
	): Uri {
		check(restore().recording?.id == recording.id) { "Meeting recording is no longer available" }
		return FileProvider.getUriForFile(context, "${context.packageName}.files", recording.file)
	}

	private fun recoverable(
		directory: File,
		metadata: Metadata,
	): RecoverableMeeting? {
		if (metadata.status != STATUS_RECORDING && metadata.status != STATUS_FINALIZING) return null
		val segments =
			metadata.segments.sortedBy(SegmentMetadata::index).map { segment ->
				val file = File(directory, segmentFilename(segment.index))
				if (
					segment.index < 0 || segment.durationMs !in MIN_SEGMENT_MS..SEGMENT_DURATION_MS + SEGMENT_DURATION_TOLERANCE_MS ||
					!file.isFile || file.length() <= 0L || file.length() != segment.sizeBytes
				) return null
				MeetingSegment(segment.index, file, segment.durationMs, segment.sizeBytes)
			}
		if (segments.map(MeetingSegment::index) != segments.indices.toList()) return null
		val duration = segments.sumOf(MeetingSegment::durationMs)
		val size = segments.sumOf(MeetingSegment::sizeBytes)
		if (duration !in MIN_DURATION_MS..MAX_DURATION_MS || size !in 1..MAX_FILE_BYTES) return null
		return RecoverableMeeting(
			MeetingRecordingTarget(metadata.id, metadata.title, metadata.createdAt),
			segments,
		)
	}

	private fun toReadyRecording(
		directory: File,
		metadata: Metadata,
	): MeetingRecording? {
		if (metadata.durationMs !in MIN_DURATION_MS..MAX_DURATION_MS) return null
		val filename = displayFilename(metadata.title)
		if (metadata.filename != null && metadata.filename != filename) return null
		val file = File(directory, AUDIO_FILE)
		if (!file.isFile || file.length() <= 0L || file.length() > MAX_FILE_BYTES) return null
		return MeetingRecording(
			id = metadata.id,
			file = file,
			title = metadata.title,
			filename = filename,
			mimeType = MIME_TYPE,
			createdAt = metadata.createdAt,
			durationMs = metadata.durationMs,
			sizeBytes = file.length(),
		)
	}

	private fun requireTarget(
		directory: File,
		target: MeetingRecordingTarget,
	): Metadata {
		val metadata = readMetadata(directory) ?: error("Meeting recording is no longer available")
		check(metadata.id == target.id && metadata.createdAt == target.createdAt) { "Invalid meeting target" }
		return metadata
	}

	private fun checkedDirectory(id: String): File {
		check(ID.matches(id)) { "Invalid meeting id" }
		val directory = File(root, id)
		check(directory.canonicalFile.parentFile == root.canonicalFile) { "Invalid meeting path" }
		return directory
	}

	private fun readMetadata(directory: File): Metadata? =
		runCatching {
			val value = Json.parseToJsonElement(File(directory, METADATA_FILE).readText()).jsonObject
			val id = value.getValue("id").jsonPrimitive.content
			if (!ID.matches(id) || id != directory.name) return null
			Metadata(
				id = id,
				title = value.getValue("title").jsonPrimitive.content.takeIf { it == reviewedTitle(it, value.getValue("createdAt").jsonPrimitive.long) } ?: return null,
				createdAt = value.getValue("createdAt").jsonPrimitive.long,
				status = value.getValue("status").jsonPrimitive.content,
				durationMs = value["durationMs"]?.jsonPrimitive?.long ?: 0L,
				filename = value["filename"]?.jsonPrimitive?.content,
				segments =
					value["segments"]?.jsonArray?.map { entry ->
						val segment = entry.jsonObject
						SegmentMetadata(
							segment.getValue("index").jsonPrimitive.int,
							segment.getValue("durationMs").jsonPrimitive.long,
							segment.getValue("sizeBytes").jsonPrimitive.long,
						)
					}.orEmpty(),
			)
		}.getOrNull()

	private fun recoverCheckpoints(
		directory: File,
		initial: Metadata,
	): Metadata? {
		var metadata = initial
		val checkpoints =
			directory.listFiles()
				?.mapNotNull { file -> CHECKPOINT_FILE.matchEntire(file.name)?.groupValues?.get(1)?.toIntOrNull()?.let { it to file } }
				?.sortedBy { it.first }
				.orEmpty()
		if (metadata.status == STATUS_READY) {
			checkpoints.forEach { (_, file) -> file.delete() }
			return metadata
		}
		for ((index, file) in checkpoints) {
			val checkpoint =
				runCatching {
					val value = Json.parseToJsonElement(file.readText()).jsonObject
					SegmentMetadata(
						value.getValue("index").jsonPrimitive.int,
						value.getValue("durationMs").jsonPrimitive.long,
						value.getValue("sizeBytes").jsonPrimitive.long,
					)
				}.getOrNull() ?: return null
			if (checkpoint.index != index) return null
			val existing = metadata.segments.firstOrNull { it.index == index }
			if (existing != null) {
				if (existing != checkpoint) return null
				file.delete()
				continue
			}
			if (index != (metadata.segments.maxOfOrNull(SegmentMetadata::index) ?: -1) + 1) return null
			if (checkpoint.durationMs !in MIN_SEGMENT_MS..SEGMENT_DURATION_MS + SEGMENT_DURATION_TOLERANCE_MS || checkpoint.sizeBytes <= 0L) return null
			if (metadata.segments.sumOf(SegmentMetadata::durationMs) + checkpoint.durationMs > MAX_DURATION_MS) return null
			if (metadata.segments.sumOf(SegmentMetadata::sizeBytes) + checkpoint.sizeBytes > MAX_FILE_BYTES) return null
			val destination = File(directory, segmentFilename(index))
			val partial = File(directory, segmentFilename(index) + PARTIAL_SUFFIX)
			when {
				destination.isFile && destination.length() == checkpoint.sizeBytes -> Unit
				partial.isFile && partial.length() == checkpoint.sizeBytes -> moveAtomically(partial, destination)
				else -> return null
			}
			metadata = metadata.copy(segments = (metadata.segments + checkpoint).sortedBy(SegmentMetadata::index))
			writeMetadata(directory, metadata)
			file.delete()
		}
		return metadata
	}

	private fun writeCheckpoint(
		directory: File,
		segment: SegmentMetadata,
	) {
		val value = buildJsonObject {
			put("index", segment.index)
			put("durationMs", segment.durationMs)
			put("sizeBytes", segment.sizeBytes)
		}
		val destination = checkpointFile(directory, segment.index)
		val temporary = File(directory, destination.name + PARTIAL_SUFFIX)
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

	private fun checkpointFile(
		directory: File,
		index: Int,
	): File = File(directory, "$SEGMENT_PREFIX%04d.checkpoint.json".format(index))

	private fun writeMetadata(
		directory: File,
		metadata: Metadata,
	) {
		val value = buildJsonObject {
			put("id", metadata.id)
			put("title", metadata.title)
			put("createdAt", metadata.createdAt)
			put("status", metadata.status)
			if (metadata.durationMs > 0L) put("durationMs", metadata.durationMs)
			metadata.filename?.let { put("filename", it) }
			put(
				"segments",
				JsonArray(
					metadata.segments.map { segment ->
						buildJsonObject {
							put("index", segment.index)
							put("durationMs", segment.durationMs)
							put("sizeBytes", segment.sizeBytes)
						}
					},
				),
			)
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

	private sealed interface Candidate {
		val id: String
		val createdAt: Long

		data class Ready(val recording: MeetingRecording) : Candidate {
			override val id: String = recording.id
			override val createdAt: Long = recording.createdAt
		}

		data class Recoverable(val meeting: RecoverableMeeting) : Candidate {
			override val id: String = meeting.target.id
			override val createdAt: Long = meeting.target.createdAt
		}
	}

	private data class SegmentMetadata(
		val index: Int,
		val durationMs: Long,
		val sizeBytes: Long,
	)

	private data class Metadata(
		val id: String,
		val title: String,
		val createdAt: Long,
		val status: String,
		val segments: List<SegmentMetadata>,
		val durationMs: Long = 0L,
		val filename: String? = null,
	)

	companion object {
		const val DIRECTORY = "meeting-recordings"
		const val MIME_TYPE = "audio/mp4"
		const val MAX_DURATION_MS = 6L * 60L * 60L * 1_000L
		const val MAX_FILE_BYTES = 256L * 1024L * 1024L
		const val SEGMENT_DURATION_MS = 15L * 60L * 1_000L
		const val MIN_DURATION_MS = 1_000L
		const val MIN_SEGMENT_MS = 250L
		private const val SEGMENT_DURATION_TOLERANCE_MS = 5_000L
		private const val METADATA_FILE = "meeting.json"
		private const val AUDIO_FILE = "meeting.m4a"
		private const val MERGED_PARTIAL_FILE = "meeting.m4a.part"
		private const val PARTIAL_SUFFIX = ".part"
		private const val STATUS_RECORDING = "recording"
		private const val STATUS_FINALIZING = "finalizing"
		private const val STATUS_READY = "ready"
		private const val DELETION_MARKER_PARTIAL_SUFFIX = ".part"
		private const val RETENTION_MS = 7L * 24L * 60L * 60L * 1_000L
		private const val CLOCK_SKEW_MS = 5L * 60L * 1_000L
		private val ID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)
		private val DELETION_MARKER = Regex("^\\.delete-(${ID.pattern.removePrefix("^").removeSuffix("$")})$", RegexOption.IGNORE_CASE)
		private val INVALID_FILENAME = Regex("[\\u0000-\\u001f\\u007f/\\\\?%*:|\"<>]")
		private val TITLE_TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH-mm")

		fun defaultTitle(createdAt: Long = System.currentTimeMillis()): String =
			"Meeting ${TITLE_TIME.format(Instant.ofEpochMilli(createdAt).atZone(ZoneId.systemDefault()))}"

		internal fun reviewedTitle(
			title: String,
			createdAt: Long,
		): String =
			title.replace(Regex("[\\u0000-\\u001f\\u007f]+"), " ")
				.replace(Regex("\\s+"), " ")
				.trim()
				.take(120)
				.ifBlank { defaultTitle(createdAt) }

		internal fun displayFilename(title: String): String =
			title.replace(INVALID_FILENAME, "-").trim().trimEnd('.').take(120).ifBlank { "Meeting recording" } + ".m4a"

		private const val SEGMENT_PREFIX = "segment-"
		private val CHECKPOINT_FILE = Regex("^segment-(\\d{4})\\.checkpoint\\.json$")
		private fun segmentFilename(index: Int): String = "$SEGMENT_PREFIX%04d.m4a".format(index)
	}
}
