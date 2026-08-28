package clara.app.system.files

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.StandardCopyOption
import java.util.UUID

data class UploadDocument(
	val filename: String,
	val mimeType: String?,
	val declaredSize: Long?,
)

internal interface UploadDocumentSource {
	fun inspect(uri: String): UploadDocument
	fun open(uri: String): InputStream
}

/** Durable app-private staging for Android Storage Access Framework documents. */
class LocalUploadStore internal constructor(
	private val root: File,
	private val documents: UploadDocumentSource,
	private val onStaged: () -> Unit = {},
	private val deleteTree: (File) -> Boolean = File::deleteRecursively,
) {
	constructor(context: Context) : this(
		durableRoot(context.applicationContext),
		ContentResolverDocuments(context.applicationContext.contentResolver),
		{ scheduleUploadRecovery(context.applicationContext) },
	)

	suspend fun stage(
		uri: Uri,
		source: RemoteFileSource,
		path: String? = null,
		overwrite: Boolean = false,
		purpose: UploadPurpose = if (source == RemoteFileSource.ASSET) UploadPurpose.ARTIFACT else UploadPurpose.WORKSPACE,
		chatSessionId: String? = null,
	): PendingUpload = stageUri(uri.toString(), source, path, overwrite, purpose, chatSessionId)

	suspend fun stageInWorkspace(
		uri: Uri,
		directory: String,
		overwrite: Boolean = false,
		purpose: UploadPurpose = UploadPurpose.WORKSPACE,
		chatSessionId: String? = null,
	): PendingUpload = stageInWorkspaceUri(uri.toString(), directory, overwrite, purpose, chatSessionId)

	suspend fun stageIncomingWorkspace(
		uri: Uri,
		directory: String = "Incoming/Android",
		chatContextSource: String? = null,
		transcribeAudio: Boolean = false,
		declaredMimeType: String? = null,
		transcriptionProfile: AudioTranscriptionProfile? = null,
		declaredFilename: String? = null,
		chatSessionId: String? = null,
	): PendingUpload =
		stageIncomingWorkspaceUri(
			uri.toString(),
			directory,
			chatContextSource,
			transcribeAudio,
			declaredMimeType,
			transcriptionProfile,
			declaredFilename,
			chatSessionId,
		)

	internal suspend fun stageUri(
		uri: String,
		source: RemoteFileSource,
		path: String? = null,
		overwrite: Boolean = false,
		purpose: UploadPurpose = if (source == RemoteFileSource.ASSET) UploadPurpose.ARTIFACT else UploadPurpose.WORKSPACE,
		chatSessionId: String? = null,
	): PendingUpload {
		if (source == RemoteFileSource.WORKSPACE && path.isNullOrBlank()) throw LocalUploadException("path_required")
			return stageResolved(uri, source, overwrite, purpose, chatSessionId = chatSessionId) { _, _ -> path }
	}

	internal suspend fun stageInWorkspaceUri(
		uri: String,
		directory: String,
		overwrite: Boolean = false,
		purpose: UploadPurpose = UploadPurpose.WORKSPACE,
		chatSessionId: String? = null,
	): PendingUpload {
		val cleanDirectory = safeWorkspaceDirectory(directory)
		return stageResolved(uri, RemoteFileSource.WORKSPACE, overwrite, purpose, chatSessionId = chatSessionId) { filename, _ ->
			if (cleanDirectory.isEmpty()) filename else "$cleanDirectory/$filename"
		}
	}

	internal suspend fun stageIncomingWorkspaceUri(
		uri: String,
		directory: String = "Incoming/Android",
		chatContextSource: String? = null,
		transcribeAudio: Boolean = false,
		declaredMimeType: String? = null,
		transcriptionProfile: AudioTranscriptionProfile? = null,
		declaredFilename: String? = null,
		chatSessionId: String? = null,
	): PendingUpload {
		val cleanDirectory = safeWorkspaceDirectory(directory)
		return stageResolved(
			uri,
			RemoteFileSource.WORKSPACE,
			overwrite = false,
			purpose = UploadPurpose.CHAT,
			chatContextSource = chatContextSource,
			transcribeAudio = transcribeAudio,
			declaredMimeType = declaredMimeType,
			transcriptionProfile = transcriptionProfile,
			declaredFilename = declaredFilename,
			chatSessionId = chatSessionId,
		) { filename, uploadId ->
			listOf(cleanDirectory, uploadId, filename).filter(String::isNotEmpty).joinToString("/")
		}
	}

	private suspend fun stageResolved(
		uri: String,
		source: RemoteFileSource,
		overwrite: Boolean,
		purpose: UploadPurpose,
		chatContextSource: String? = null,
		transcribeAudio: Boolean = false,
		declaredMimeType: String? = null,
		transcriptionProfile: AudioTranscriptionProfile? = null,
		declaredFilename: String? = null,
		chatSessionId: String? = null,
		pathForFilename: (filename: String, uploadId: String) -> String?,
	): PendingUpload =
		withContext(Dispatchers.IO) {
			val document = documents.inspect(uri)
			val filename = safeFilename(declaredFilename ?: document.filename)
			val uploadId = UUID.randomUUID().toString()
			val path = pathForFilename(filename, uploadId)
			val mimeType = safeMimeType(declaredMimeType ?: document.mimeType, filename)
			if (transcribeAudio && !mimeType.startsWith("audio/")) throw LocalUploadException("invalid_transcription_source")
			if (!transcribeAudio && transcriptionProfile != null) throw LocalUploadException("invalid_transcription_profile")
			val resolvedTranscriptionProfile =
				if (transcribeAudio) transcriptionProfile ?: AudioTranscriptionProfile.VOICE_NOTE else null
			val limit = limitFor(source)
			if (document.declaredSize != null && document.declaredSize !in 0..limit) {
				throw LocalUploadException("file_too_large")
			}
			val directory = File(root, uploadId)
			val temporary = File(directory, "$CONTENT_FILE.part")
			val content = File(directory, CONTENT_FILE)
			try {
				if (!directory.mkdirs() && !directory.isDirectory) throw LocalUploadException("staging_unavailable")
				copyBounded(documents.open(uri), temporary, limit)
				if (!temporary.renameTo(content)) throw LocalUploadException("staging_publish_failed")
				val pending =
					PendingUpload(
						uploadId = uploadId,
						file = content,
						source = source,
						purpose = purpose,
						path = path,
						filename = filename,
						mimeType = mimeType,
						overwrite = overwrite,
						chatContextSource = chatContextSource,
						transcribeAudio = transcribeAudio,
						transcriptionProfile = resolvedTranscriptionProfile,
						chatSessionId = chatSessionId,
						chatTargetAssigned = purpose == UploadPurpose.CHAT,
					)
				writeMetadata(directory, pending)
				runCatching(onStaged)
				pending
			} catch (error: Throwable) {
				directory.deleteRecursively()
				throw error
			}
		}

	suspend fun pending(): List<PendingUpload> =
		withContext(Dispatchers.IO) {
			pendingNow()
		}

	suspend fun find(uploadId: String): PendingUpload? =
		withContext(Dispatchers.IO) {
			if (!UPLOAD_ID.matches(uploadId)) throw LocalUploadException("invalid_upload_id")
			pendingNow().firstOrNull { it.uploadId == uploadId }
		}

	/** Persist the authenticated server result before callers remove staged bytes. */
	suspend fun markCompleted(
		uploadId: String,
		result: JsonObject,
	): PendingUpload =
		withContext(Dispatchers.IO) {
			if (!UPLOAD_ID.matches(uploadId)) throw LocalUploadException("invalid_upload_id")
			val directory = File(root, uploadId)
			val pending = readMetadata(directory) ?: throw LocalUploadException("upload_not_found")
			if (deletionMarker(uploadId).isFile) throw LocalUploadException("upload_discard_pending")
			val completed = pending.copy(completedResult = result, completedAtMs = System.currentTimeMillis(), cancelPending = false)
			writeMetadata(directory, completed)
			completed
		}

	/** Commit cancellation intent before any remote cancellation attempt. */
	suspend fun markCancellationPending(uploadId: String): PendingUpload =
		withContext(Dispatchers.IO) {
			if (!UPLOAD_ID.matches(uploadId)) throw LocalUploadException("invalid_upload_id")
			val directory = File(root, uploadId)
			val pending = readMetadata(directory) ?: throw LocalUploadException("upload_not_found")
			if (deletionMarker(uploadId).isFile) throw LocalUploadException("upload_discard_pending")
			if (pending.completedResult != null || pending.cancelPending) return@withContext pending
			val cancelling = pending.copy(cancelPending = true)
			writeMetadata(directory, cancelling)
			cancelling
		}

	suspend fun pruneCompleted(olderThanMs: Long) =
		withContext(Dispatchers.IO) {
			pending()
				.filter { upload ->
					!upload.discardPending &&
					upload.purpose != UploadPurpose.CHAT &&
						upload.completedResult != null &&
						(upload.completedAtMs ?: Long.MAX_VALUE) < olderThanMs
				}
				.forEach { discard(it.uploadId) }
		}

	suspend fun discard(uploadId: String): Boolean =
		withContext(Dispatchers.IO) {
			if (!UPLOAD_ID.matches(uploadId)) throw LocalUploadException("invalid_upload_id")
			val directory = File(root, uploadId)
			val rootPath = root.canonicalFile.toPath()
			if (directory.canonicalFile.parentFile?.toPath() != rootPath) throw LocalUploadException("invalid_upload_id")
			val marker = deletionMarker(uploadId)
			if (!directory.exists()) {
				marker.delete()
				return@withContext true
			}
			if (marker.isFile) {
				if (!deleteTree(directory)) return@withContext false
				marker.delete()
				return@withContext true
			}
			val pending = readMetadata(directory) ?: throw LocalUploadException("upload_not_found")
			if (!writeDeletionMarker(pending)) throw LocalUploadException("discard_commit_failed")
			if (!deleteTree(directory)) return@withContext false
			marker.delete()
			true
		}

	private fun pendingNow(): List<PendingUpload> {
		val deletionFailures = processDeletionMarkers()
		val deletingIds = deletionFailures.mapTo(mutableSetOf(), PendingUpload::uploadId)
		val ordinary =
			root.listFiles()
				?.asSequence()
				?.filter(File::isDirectory)
				?.filterNot { it.name in deletingIds }
				?.mapNotNull(::readMetadata)
				?.toList()
				.orEmpty()
		return (ordinary + deletionFailures).sortedBy { it.file.lastModified() }
	}

	private fun processDeletionMarkers(): List<PendingUpload> {
		if (!root.isDirectory) return emptyList()
		root.listFiles()?.filter { it.name.endsWith(DELETION_MARKER_PARTIAL_SUFFIX) }?.forEach(File::delete)
		return root.listFiles()
			?.mapNotNull { marker ->
				val id = DELETION_MARKER.matchEntire(marker.name)?.groupValues?.get(1) ?: return@mapNotNull null
				val directory = File(root, id)
				if (!directory.exists() || deleteTree(directory)) {
					marker.delete()
					return@mapNotNull null
				}
				runCatching { readMetadataValue(marker.readText(), directory, requireContent = false) }.getOrNull()?.copy(discardPending = true)
					?: PendingUpload(
						uploadId = id,
						file = File(directory, CONTENT_FILE),
						source = RemoteFileSource.WORKSPACE,
						purpose = UploadPurpose.WORKSPACE,
						path = "Private upload pending deletion",
						filename = "Private upload pending deletion",
						discardPending = true,
					)
			}.orEmpty()
	}

	private fun writeDeletionMarker(pending: PendingUpload): Boolean {
		if (!root.mkdirs() && !root.isDirectory) return false
		val marker = deletionMarker(pending.uploadId)
		val temporary = File(root, marker.name + DELETION_MARKER_PARTIAL_SUFFIX)
		return runCatching {
			FileOutputStream(temporary).use { output ->
				output.write(metadataValue(pending).toString().toByteArray(Charsets.UTF_8))
				output.fd.sync()
			}
			moveAtomically(temporary, marker)
			true
		}.getOrDefault(false).also { temporary.delete() }
	}

	private fun deletionMarker(uploadId: String): File = File(root, ".delete-$uploadId.json")

	private fun readMetadata(directory: File): PendingUpload? =
		runCatching {
			readMetadataValue(File(directory, METADATA_FILE).readText(), directory)
		}.getOrNull()

	private fun readMetadataValue(
		value: String,
		directory: File,
		requireContent: Boolean = true,
	): PendingUpload? =
		runCatching {
			val objectValue = Json.parseToJsonElement(value) as JsonObject
			val uploadId = objectValue.string("uploadId") ?: return null
			if (!UPLOAD_ID.matches(uploadId) || directory.name != uploadId) return null
			val file = File(directory, CONTENT_FILE)
			if (requireContent && !file.isFile) return null
			PendingUpload(
				uploadId = uploadId,
				file = file,
				source = RemoteFileSource.valueOf(objectValue.string("source") ?: return null),
				purpose =
					runCatching { UploadPurpose.valueOf(objectValue.string("purpose").orEmpty()) }
						.getOrElse {
							if (objectValue.string("source") == RemoteFileSource.ASSET.name) UploadPurpose.ARTIFACT else UploadPurpose.WORKSPACE
						},
				path = objectValue.string("path"),
				filename = objectValue.string("filename") ?: return null,
				mimeType = objectValue.string("mimeType") ?: return null,
				overwrite = objectValue.boolean("overwrite"),
				chatContextSource = objectValue.string("chatContextSource"),
				transcribeAudio = objectValue.boolean("transcribeAudio"),
				transcriptionProfile =
					AudioTranscriptionProfile.fromWireName(objectValue.string("transcriptionProfile"))
						?: if (objectValue.boolean("transcribeAudio")) AudioTranscriptionProfile.VOICE_NOTE else null,
				chatSessionId = objectValue.string("chatSessionId"),
				chatTargetAssigned = objectValue.boolean("chatTargetAssigned"),
				completedResult = objectValue["completedResult"] as? JsonObject,
				completedAtMs = objectValue.string("completedAtMs")?.toLongOrNull(),
				cancelPending = objectValue.boolean("cancelPending"),
			)
		}.getOrNull()

	private fun writeMetadata(
		directory: File,
		pending: PendingUpload,
	) {
		val temporary = File(directory, "$METADATA_FILE.part")
		val destination = File(directory, METADATA_FILE)
		val value = metadataValue(pending)
		FileOutputStream(temporary).use { output ->
			output.write(value.toString().toByteArray())
			output.fd.sync()
		}
		moveAtomically(temporary, destination)
	}

	private fun metadataValue(pending: PendingUpload): JsonObject =
		buildJsonObject {
			put("uploadId", pending.uploadId)
			put("source", pending.source.name)
			put("purpose", pending.purpose.name)
			if (pending.path != null) put("path", pending.path)
			put("filename", pending.filename)
			put("mimeType", pending.mimeType)
			put("overwrite", pending.overwrite)
			if (pending.chatContextSource != null) put("chatContextSource", pending.chatContextSource)
			if (pending.transcribeAudio) put("transcribeAudio", true)
			pending.transcriptionProfile?.let { put("transcriptionProfile", it.wireName) }
			if (pending.chatSessionId != null) put("chatSessionId", pending.chatSessionId)
			if (pending.chatTargetAssigned) put("chatTargetAssigned", true)
			pending.completedResult?.let { put("completedResult", it) }
			pending.completedAtMs?.let { put("completedAtMs", it) }
			if (pending.cancelPending) put("cancelPending", true)
		}

	private fun moveAtomically(
		temporary: File,
		destination: File,
	) {
		try {
			java.nio.file.Files.move(
				temporary.toPath(),
				destination.toPath(),
				StandardCopyOption.ATOMIC_MOVE,
				StandardCopyOption.REPLACE_EXISTING,
			)
		} catch (_: AtomicMoveNotSupportedException) {
			java.nio.file.Files.move(temporary.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING)
		} catch (error: Throwable) {
			temporary.delete()
			throw LocalUploadException("metadata_publish_failed")
		}
	}

	private fun copyBounded(
		input: InputStream,
		destination: File,
		limit: Long,
	) {
		input.use { source ->
			FileOutputStream(destination).use { output ->
				val buffer = ByteArray(64 * 1024)
				var total = 0L
				while (true) {
					val count = source.read(buffer)
					if (count < 0) break
					total += count
					if (total > limit) throw LocalUploadException("file_too_large")
					output.write(buffer, 0, count)
				}
				output.fd.sync()
			}
		}
	}

	companion object {
		const val DIRECTORY = "clara-uploads"
		private const val CONTENT_FILE = "content"
		private const val METADATA_FILE = "upload.json"
		private const val DELETION_MARKER_PARTIAL_SUFFIX = ".part"
		private const val MAX_WORKSPACE_BYTES = 512L * 1024 * 1024
		private const val MAX_ASSET_BYTES = 32L * 1024 * 1024
		private val UPLOAD_ID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)
		private val DELETION_MARKER = Regex("^\\.delete-(${UPLOAD_ID.pattern.removePrefix("^").removeSuffix("$")})\\.json$", RegexOption.IGNORE_CASE)

		private fun durableRoot(context: Context): File {
			val destination = File(context.noBackupFilesDir, DIRECTORY)
			val legacy = File(context.cacheDir, DIRECTORY)
			if (legacy.isDirectory) {
				destination.mkdirs()
				legacy.listFiles()?.filter(File::isDirectory)?.forEach { old ->
					val current = File(destination, old.name)
					if (!current.exists()) old.renameTo(current)
				}
				if (legacy.listFiles().isNullOrEmpty()) legacy.delete()
			}
			return destination
		}

		private fun limitFor(source: RemoteFileSource): Long =
			if (source == RemoteFileSource.ASSET) MAX_ASSET_BYTES else MAX_WORKSPACE_BYTES

		private fun safeFilename(value: String): String {
			val clean = value.trim().map { character ->
				if (character == '/' || character == '\\' || character.code < 32) '_' else character
			}.joinToString("").take(160)
			if (clean.isBlank() || clean == "." || clean == "..") throw LocalUploadException("invalid_filename")
			return clean
		}

		private fun safeWorkspaceDirectory(value: String): String {
			val clean = value.trim().removePrefix("@/")
			if (clean.isEmpty()) return ""
			if (clean.startsWith('/') || clean.contains('\\')) throw LocalUploadException("invalid_workspace_directory")
			val parts = clean.split('/')
			if (parts.any { it.isBlank() || it == "." || it == ".." || it.any { character -> character.code < 32 } }) {
				throw LocalUploadException("invalid_workspace_directory")
			}
			return parts.joinToString("/")
		}

		private fun safeMimeType(value: String?, filename: String): String {
			val supplied = value?.trim()?.lowercase()
			if (supplied != null && MIME_TYPE.matches(supplied)) return supplied
			val extension = MimeTypeMap.getFileExtensionFromUrl(filename).lowercase()
			return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream"
		}

		private val MIME_TYPE = Regex("^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*(?:;[a-z0-9=._ -]+)?$")
	}
}

class LocalUploadException(
	val reason: String,
) : RuntimeException(reason)

private class ContentResolverDocuments(
	private val resolver: ContentResolver,
) : UploadDocumentSource {
	override fun inspect(uri: String): UploadDocument {
		val parsed = Uri.parse(uri)
		var filename: String? = null
		var size: Long? = null
		resolver.query(parsed, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
			if (cursor.moveToFirst()) {
				val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
				val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
				if (nameIndex >= 0 && !cursor.isNull(nameIndex)) filename = cursor.getString(nameIndex)
				if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex)
			}
		}
		return UploadDocument(
			filename = filename ?: parsed.lastPathSegment?.substringAfterLast('/') ?: "upload",
			mimeType = resolver.getType(parsed),
			declaredSize = size,
		)
	}

	override fun open(uri: String): InputStream =
		resolver.openInputStream(Uri.parse(uri)) ?: throw LocalUploadException("document_unavailable")
}

private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.content

private fun JsonObject.boolean(key: String): Boolean = string(key)?.toBooleanStrictOrNull() ?: false

private fun scheduleUploadRecovery(context: Context) {
	DataSyncService.INSTANCE?.drainUploads() ?: ClaraBackgroundSync.enqueueCatchUp(context)
}
