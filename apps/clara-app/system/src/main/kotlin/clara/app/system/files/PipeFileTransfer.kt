package clara.app.system.files

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.io.RandomAccessFile
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Base64

enum class RemoteFileSource(
	val wireName: String,
) {
	ASSET("asset"),
	WORKSPACE("workspace"),
}

data class RemoteFile(
	val source: RemoteFileSource,
	val key: String,
) {
	init {
		require(key.isNotBlank()) { "Remote file key is required" }
	}
}

data class DownloadedFile(
	val file: File,
	val displayName: String,
	val mimeType: String,
	val sizeBytes: Long,
	val sha256: String,
)

/**
 * Crash-resumable, hash-verifying file materializer. Bytes stay in an
 * app-private transfer directory until the complete file is fsynced and
 * atomically renamed; callers never observe a partial file.
 */
class PipeFileTransfer(
	private val root: File,
	private val fetch: suspend (RemoteFile, Long, suspend (JsonObject) -> Unit) -> Unit,
) {
	suspend fun download(
		remote: RemoteFile,
		expectedSha256: String? = null,
	): DownloadedFile {
		val normalizedExpected = expectedSha256?.lowercase()?.also(::requireSha256)
		val directory = File(root, transferKey(remote)).also { require(it.mkdirs() || it.isDirectory) }
		val partial = File(directory, "content.part")
		if (partial.length() > MAX_FILE_BYTES) partial.delete()

		var freshRetryAvailable = true
		while (true) {
			val resumed = partial.length() > 0
			try {
				return downloadOnce(remote, normalizedExpected, directory, partial)
			} catch (error: FreshRetry) {
				partial.delete()
				if (!freshRetryAvailable) throw FileTransferException(error.message ?: "File verification failed", error)
				freshRetryAvailable = false
				continue
			} catch (error: FileTransferException) {
				if (resumed && error.reason == "offset_out_of_range" && freshRetryAvailable) {
					partial.delete()
					freshRetryAvailable = false
					continue
				}
				if (error.protocolFailure) partial.delete()
				throw error
			}
		}
	}

	private suspend fun downloadOnce(
		remote: RemoteFile,
		expectedSha256: String?,
		directory: File,
		partial: File,
	): DownloadedFile {
		var nextOffset = partial.length()
		var filename: String? = null
		var mimeType: String? = null
		var sizeBytes: Long? = null
		var reportedSha256: String? = null
		var finalSeen = false

		RandomAccessFile(partial, "rw").use { output ->
			output.seek(nextOffset)
			fetch(remote, nextOffset) { frame ->
				val type = frame.string("t")
				if (type == "file.reject") {
					throw FileTransferException(frame.string("reason") ?: "file_rejected")
				}
				if (type != "file.chunk") throw protocol("unexpected_frame")
				validateIdentity(remote, frame)
				val offset = frame.long("offset") ?: throw protocol("missing_offset")
				if (offset != nextOffset) throw protocol("non_contiguous_offset")

				frame.string("filename")?.let { filename = safeFilename(it) }
				frame.string("mimeType")?.let { mimeType = safeMimeType(it) }
				frame.long("sizeBytes")?.let {
					if (it < 0 || it > MAX_FILE_BYTES) throw protocol("invalid_file_size")
					sizeBytes = it
				}
				val encoded = frame.string("data") ?: throw protocol("missing_data")
				val bytes =
					try {
						Base64.getDecoder().decode(encoded)
					} catch (_: IllegalArgumentException) {
						throw protocol("invalid_base64")
					}
				if (bytes.size > MAX_CHUNK_BYTES) throw protocol("chunk_too_large")
				if (nextOffset + bytes.size > MAX_FILE_BYTES) throw protocol("file_too_large")
				output.write(bytes)
				nextOffset += bytes.size

				if (frame.boolean("final")) {
					if (finalSeen) throw protocol("duplicate_final")
					finalSeen = true
					reportedSha256 = frame.string("fileSha256")?.lowercase() ?: throw protocol("missing_hash")
					requireSha256(reportedSha256!!)
					if (sizeBytes == null || filename == null || mimeType == null) throw protocol("missing_metadata")
					if (nextOffset != sizeBytes) throw protocol("size_mismatch")
					output.fd.sync()
				}
			}
		}
		if (!finalSeen) throw protocol("missing_final")

		val actualSha256 = sha256(partial)
		if (actualSha256 != reportedSha256 || (expectedSha256 != null && actualSha256 != expectedSha256)) {
			throw FreshRetry("File checksum mismatch")
		}
		val displayName = checkNotNull(filename)
		val target = File(directory, displayName)
		directory.listFiles()?.forEach { if (it != partial && it != target) it.delete() }
		publishAtomically(partial, target)
		return DownloadedFile(
			file = target,
			displayName = displayName,
			mimeType = checkNotNull(mimeType),
			sizeBytes = checkNotNull(sizeBytes),
			sha256 = actualSha256,
		)
	}

	private fun validateIdentity(
		remote: RemoteFile,
		frame: JsonObject,
	) {
		if (frame.string("source") != remote.source.wireName) throw protocol("source_mismatch")
		val keyField = if (remote.source == RemoteFileSource.ASSET) "assetId" else "path"
		if (frame.string(keyField) != remote.key) throw protocol("key_mismatch")
	}

	private fun transferKey(remote: RemoteFile): String =
		MessageDigest
			.getInstance("SHA-256")
			.digest("${remote.source.wireName}\u0000${remote.key}".toByteArray())
			.joinToString("") { "%02x".format(it) }

	private fun publishAtomically(
		partial: File,
		target: File,
	) {
		try {
			Files.move(
				partial.toPath(),
				target.toPath(),
				StandardCopyOption.ATOMIC_MOVE,
				StandardCopyOption.REPLACE_EXISTING,
			)
		} catch (_: AtomicMoveNotSupportedException) {
			Files.move(partial.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
		}
	}

	private fun sha256(file: File): String {
		val digest = MessageDigest.getInstance("SHA-256")
		file.inputStream().buffered().use { input ->
			val buffer = ByteArray(64 * 1024)
			while (true) {
				val read = input.read(buffer)
				if (read < 0) break
				digest.update(buffer, 0, read)
			}
		}
		return digest.digest().joinToString("") { "%02x".format(it) }
	}

	private fun safeFilename(value: String): String {
		val clean = value.trim().replace(Regex("[\\/\\u0000-\\u001f]"), "_").take(160)
		return clean.takeUnless { it.isBlank() || it == "." || it == ".." } ?: "download"
	}

	private fun safeMimeType(value: String): String {
		val clean = value.trim().lowercase()
		if (!MIME.matches(clean)) throw protocol("invalid_mime_type")
		return clean
	}

	private fun requireSha256(value: String) {
		if (!SHA256.matches(value)) throw protocol("invalid_hash")
	}

	private fun protocol(reason: String) = FileTransferException(reason, protocolFailure = true)

	private class FreshRetry(
		message: String,
	) : RuntimeException(message)

	companion object {
		const val MAX_CHUNK_BYTES = 256 * 1024
		const val MAX_FILE_BYTES = 512L * 1024 * 1024
		private val SHA256 = Regex("^[0-9a-f]{64}$")
		private val MIME = Regex("^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*(?:;[a-z0-9=._ -]+)?$")
	}
}

class FileTransferException(
	val reason: String,
	cause: Throwable? = null,
	internal val protocolFailure: Boolean = false,
) : RuntimeException(reason, cause)

private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.content

private fun JsonObject.long(key: String): Long? = string(key)?.toLongOrNull()

private fun JsonObject.boolean(key: String): Boolean = string(key)?.toBooleanStrictOrNull() ?: false
