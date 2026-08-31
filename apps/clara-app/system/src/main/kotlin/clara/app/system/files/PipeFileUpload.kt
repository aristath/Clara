package clara.app.system.files

import clara.app.system.pipe.PipeConnection
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID

data class PendingUpload(
	val uploadId: String = UUID.randomUUID().toString(),
	val file: File,
	val source: RemoteFileSource,
	val purpose: UploadPurpose = if (source == RemoteFileSource.ASSET) UploadPurpose.ARTIFACT else UploadPurpose.WORKSPACE,
	val path: String? = null,
	val filename: String = file.name,
	val mimeType: String = "application/octet-stream",
	val overwrite: Boolean = false,
	val chatContextSource: String? = null,
	val transcribeAudio: Boolean = false,
	val transcriptionProfile: AudioTranscriptionProfile? = null,
	/** Conversation draft that owns a chat attachment; null is the unsent new-chat draft. */
	val chatSessionId: String? = null,
	/** False only for upload metadata written before conversation ownership existed. */
	val chatTargetAssigned: Boolean = false,
	/** Durable server receipt. A completed upload must never be transferred a second time. */
	val completedResult: JsonObject? = null,
	val completedAtMs: Long? = null,
	/** Explicit deletion was committed locally; this content must never be uploaded again. */
	val discardPending: Boolean = false,
	/** A user cancellation was committed locally and must resolve before this identity can upload. */
	val cancelPending: Boolean = false,
)

enum class AudioTranscriptionProfile(
	val wireName: String,
) {
	VOICE_NOTE("voice_note"),
	MEETING("meeting"),
	;

	companion object {
		fun fromWireName(value: String?): AudioTranscriptionProfile? = entries.firstOrNull { it.wireName == value }
	}
}

enum class UploadPurpose {
	ARTIFACT,
	CHAT,
	PHONE_FOLDER,
	WORKSPACE,
}

data class UploadResult(
	val uploadId: String,
	val result: JsonObject,
)

/** Sequential, acknowledged upload client. Reusing [PendingUpload.uploadId] after any I/O failure resumes safely. */
class PipeFileUpload(
	private val exchange: suspend (JsonObject) -> JsonObject,
) {
	constructor(connector: PipeConnection) : this({ frame ->
		val finalChunk = frame.string("t") == "file.put.chunk" && frame.boolean("final")
		connector.request(frame, timeoutMs = if (finalChunk) FINAL_ACK_TIMEOUT_MS else 60_000)
	})

	suspend fun upload(
		pending: PendingUpload,
		onProgress: (sent: Long, total: Long) -> Unit = { _, _ -> },
	): UploadResult {
		validate(pending)
		val size = pending.file.length()
		val sha256 = sha256(pending.file)
		var checksumRetry = true
		var ack =
			requestAck(
				filePutFrame(
					pending.uploadId,
					pending.source.wireName,
					pending.path,
					pending.filename,
					pending.mimeType,
					size,
					sha256,
					pending.overwrite,
					pending.transcribeAudio,
					pending.transcriptionProfile,
				),
				pending.uploadId,
			)
		if (ack.complete) return UploadResult(pending.uploadId, ack.result ?: JsonObject(emptyMap()))
		var offset = ack.nextOffset
		if (offset !in 0..size) throw FileUploadException("invalid_resume_offset", pending.uploadId)
		onProgress(offset, size)

		RandomAccessFile(pending.file, "r").use { input ->
			input.seek(offset)
			while (true) {
				val remaining = size - offset
				val count = minOf(CHUNK_BYTES.toLong(), remaining).toInt()
				val bytes = ByteArray(count)
				if (count > 0) input.readFully(bytes)
				val final = offset + count == size
				val expectedOffset = offset + count
				// This callback reports bytes handed to the authenticated pipe. In
				// particular, it lets voice-note UI distinguish transfer from the
				// potentially longer box-side verification/transcription phase.
				onProgress(expectedOffset, size)
				try {
					ack =
						requestAck(
							filePutChunkFrame(
								pending.uploadId,
								offset,
								Base64.getEncoder().encodeToString(bytes),
								final,
							),
							pending.uploadId,
						)
				} catch (error: FileUploadException) {
					if (error.reason == "checksum_mismatch" && error.nextOffset == 0L && checksumRetry) {
						checksumRetry = false
						offset = 0
						input.seek(0)
						onProgress(0, size)
						continue
					}
					throw error
				}
				if (ack.nextOffset != expectedOffset) throw FileUploadException("invalid_ack_offset", pending.uploadId)
				offset = expectedOffset
				if (final) {
					if (!ack.complete) throw FileUploadException("missing_complete_ack", pending.uploadId)
					return UploadResult(pending.uploadId, ack.result ?: JsonObject(emptyMap()))
				}
			}
		}
	}

	suspend fun cancel(uploadId: String): UploadResult? {
		val ack = requestAck(filePutCancelFrame(uploadId), uploadId)
		if (ack.complete) return UploadResult(uploadId, ack.result ?: JsonObject(emptyMap()))
		if (!ack.cancelled) throw FileUploadException("cancel_not_acknowledged", uploadId)
		return null
	}

	private suspend fun requestAck(frame: JsonObject, uploadId: String): Ack {
		val response = exchange(frame)
		val type = response.string("t")
		if (type == "file.put.reject") {
			throw FileUploadException(
				reason = response.string("reason") ?: "upload_rejected",
				uploadId = uploadId,
				nextOffset = response.long("nextOffset"),
			)
		}
		if (type != "file.put.ack" || response.string("uploadId") != uploadId) {
			throw FileUploadException("invalid_upload_ack", uploadId)
		}
		return Ack(
			nextOffset = response.long("nextOffset") ?: throw FileUploadException("missing_ack_offset", uploadId),
			complete = response.boolean("complete"),
			cancelled = response.boolean("cancelled"),
			result = response["result"] as? JsonObject,
		)
	}

	private fun filePutFrame(
		uploadId: String,
		source: String,
		path: String?,
		filename: String,
		mimeType: String,
		sizeBytes: Long,
		fileSha256: String,
		overwrite: Boolean,
		transcribeAudio: Boolean,
		transcriptionProfile: AudioTranscriptionProfile?,
	) = buildJsonObject {
		put("t", "file.put")
		put("uploadId", uploadId)
		put("source", source)
		if (path != null) put("path", path)
		put("filename", filename)
		put("mimeType", mimeType)
		put("sizeBytes", sizeBytes)
		put("fileSha256", fileSha256)
		put("overwrite", overwrite)
		if (transcribeAudio) put("transcribeAudio", true)
		if (transcriptionProfile != null) put("transcriptionProfile", transcriptionProfile.wireName)
	}

	private fun filePutChunkFrame(uploadId: String, offset: Long, data: String, final: Boolean) =
		buildJsonObject {
			put("t", "file.put.chunk")
			put("uploadId", uploadId)
			put("offset", offset)
			put("data", data)
			if (final) put("final", true)
		}

	private fun filePutCancelFrame(uploadId: String) = buildJsonObject {
		put("t", "file.put.cancel")
		put("uploadId", uploadId)
	}

	private fun validate(pending: PendingUpload) {
		if (!pending.file.isFile) throw FileUploadException("source_not_found", pending.uploadId)
		val max = if (pending.source == RemoteFileSource.ASSET) MAX_ASSET_BYTES else MAX_WORKSPACE_BYTES
		if (pending.file.length() > max) throw FileUploadException("file_too_large", pending.uploadId)
		if (pending.filename.isBlank()) throw FileUploadException("filename_required", pending.uploadId)
		if (pending.source == RemoteFileSource.WORKSPACE && pending.path.isNullOrBlank()) {
			throw FileUploadException("path_required", pending.uploadId)
		}
		if (pending.transcribeAudio && (pending.source != RemoteFileSource.WORKSPACE || !pending.mimeType.startsWith("audio/"))) {
			throw FileUploadException("invalid_transcription_source", pending.uploadId)
		}
		if (!pending.transcribeAudio && pending.transcriptionProfile != null) {
			throw FileUploadException("invalid_transcription_profile", pending.uploadId)
		}
	}

	private fun sha256(file: File): String {
		val digest = MessageDigest.getInstance("SHA-256")
		file.inputStream().buffered().use { input ->
			val buffer = ByteArray(64 * 1024)
			while (true) {
				val count = input.read(buffer)
				if (count < 0) break
				digest.update(buffer, 0, count)
			}
		}
		return digest.digest().joinToString("") { "%02x".format(it) }
	}

	private data class Ack(
		val nextOffset: Long,
		val complete: Boolean,
		val cancelled: Boolean,
		val result: JsonObject?,
	)

	companion object {
		private const val FINAL_ACK_TIMEOUT_MS = 60L * 60L * 1_000L
		const val CHUNK_BYTES = 192 * 1024
		private const val MAX_WORKSPACE_BYTES = 512L * 1024 * 1024
		private const val MAX_ASSET_BYTES = 32L * 1024 * 1024
	}
}

class FileUploadException(
	val reason: String,
	val uploadId: String,
	val nextOffset: Long? = null,
) : RuntimeException(reason)

private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.content

private fun JsonObject.long(key: String): Long? = string(key)?.toLongOrNull()

private fun JsonObject.boolean(key: String): Boolean = string(key)?.toBooleanStrictOrNull() ?: false
