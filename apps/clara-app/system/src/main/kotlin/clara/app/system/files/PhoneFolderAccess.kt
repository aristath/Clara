package clara.app.system.files

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import clara.app.system.security.SensitiveDraftStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.security.MessageDigest

enum class PhoneFolderState {
	AVAILABLE,
	PERMISSION_LOST,
	UNAVAILABLE,
}

data class LinkedPhoneFolder(
	val id: String,
	val displayName: String,
	val treeUri: String,
	val writable: Boolean,
	val linkedAt: Long,
	val state: PhoneFolderState = PhoneFolderState.AVAILABLE,
	val error: String? = null,
)

data class PhoneFolderDocument(
	val folderId: String,
	val uri: String,
	val displayName: String,
	val mimeType: String,
	val sizeBytes: Long?,
	val modifiedAt: Long?,
	val directory: Boolean,
	val canWrite: Boolean,
	val canCreate: Boolean,
	val canRename: Boolean,
	val canDelete: Boolean,
) {
	val textLike: Boolean
		get() = phoneDocumentIsTextLike(displayName, mimeType)
}

data class PhoneFolderListing(
	val folder: LinkedPhoneFolder,
	val directory: PhoneFolderDocument,
	val entries: List<PhoneFolderDocument>,
	val truncated: Boolean,
)

class PhoneFolderException(
	val reason: String,
	cause: Throwable? = null,
) : RuntimeException(reason, cause)

/**
 * Persistent, user-scoped Storage Access Framework authority.
 *
 * Raw provider URIs can reveal account and path information, so linked roots
 * are kept in the existing Keystore-encrypted private store. Every operation
 * re-checks Android's live persisted grant and proves that the target document
 * belongs to that exact tree before touching it.
 */
class PhoneFolderAccess(
	context: Context,
) {
	private val appContext = context.applicationContext
	private val resolver = appContext.contentResolver
	private val store = SensitiveDraftStore(appContext)

	suspend fun link(
		treeUri: Uri,
		grantedFlags: Int,
	): LinkedPhoneFolder = withContext(Dispatchers.IO) {
		validateTreeUri(treeUri)
		val permissionAlreadyHeld = persistedPermission(treeUri.toString()) != null
		val currentRecords = records()
		val acquiredFlags = takeDurablePermission(treeUri, grantedFlags)
		try {
			val root = inspectRoot(treeUri, acquiredFlags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION != 0)
			val existing = currentRecords.firstOrNull { it.id == folderId(treeUri.toString()) }
			val record =
				LinkedPhoneFolder(
					id = folderId(treeUri.toString()),
					displayName = root.displayName,
					treeUri = treeUri.toString(),
					writable = acquiredFlags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION != 0,
					linkedAt = existing?.linkedAt ?: System.currentTimeMillis(),
				)
			writeRecords(currentRecords.filterNot { it.id == record.id } + record)
			record
		} catch (error: Throwable) {
			if (!permissionAlreadyHeld) releasePermission(treeUri)
			throw error
		}
	}

	suspend fun folders(): List<LinkedPhoneFolder> = withContext(Dispatchers.IO) {
		records().map { record ->
			val permission = persistedPermission(record.treeUri)
			if (permission == null || !permission.isReadPermission) {
				record.copy(
					writable = false,
					state = PhoneFolderState.PERMISSION_LOST,
					error = "Android no longer grants access. Choose the folder again to reconnect it.",
				)
			} else {
				runCatching {
					val uri = Uri.parse(record.treeUri)
					val root = inspectRoot(uri, permission.isWritePermission)
					record.copy(
						displayName = root.displayName,
						writable = permission.isWritePermission,
						state = PhoneFolderState.AVAILABLE,
						error = null,
					)
				}.getOrElse { error ->
					record.copy(
						writable = permission.isWritePermission,
						state = PhoneFolderState.UNAVAILABLE,
						error = phoneFolderErrorMessage(error, "Android could not open this folder."),
					)
				}
			}
		}.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER, LinkedPhoneFolder::displayName))
	}

	suspend fun unlink(folderId: String) = withContext(Dispatchers.IO) {
		val current = records()
		val record = current.firstOrNull { it.id == folderId } ?: return@withContext
		releasePermission(Uri.parse(record.treeUri))
		writeRecords(current.filterNot { it.id == folderId })
	}

	suspend fun list(
		folderId: String,
		directoryUri: String? = null,
	): PhoneFolderListing = withContext(Dispatchers.IO) {
		val authority = requireAuthority(folderId)
		val tree = Uri.parse(authority.treeUri)
		val target = directoryUri?.let(Uri::parse) ?: rootDocumentUri(tree)
		requireInsideTree(tree, target)
		val directory = inspectDocument(authority, target)
		if (!directory.directory) throw PhoneFolderException("not_a_directory")
		val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(target))
		val children = mutableListOf<PhoneFolderDocument>()
		var truncated = false
		try {
			resolver.query(childrenUri, DOCUMENT_PROJECTION, null, null, null)?.use { cursor ->
				while (cursor.moveToNext()) {
					if (children.size >= MAX_DIRECTORY_ENTRIES) {
						truncated = true
						break
					}
					val documentId = cursor.requiredString(Document.COLUMN_DOCUMENT_ID)
					val uri = DocumentsContract.buildDocumentUriUsingTree(tree, documentId)
					children += documentFromCursor(authority, uri.toString(), cursor)
				}
			} ?: throw PhoneFolderException("folder_unavailable")
		} catch (error: PhoneFolderException) {
			throw error
		} catch (error: Throwable) {
			throw PhoneFolderException("folder_unavailable", error)
		}
		PhoneFolderListing(
			folder = authority,
			directory = directory,
			entries = children.sortedWith(compareByDescending<PhoneFolderDocument> { it.directory }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.displayName }),
			truncated = truncated,
		)
	}

	suspend fun inspect(
		folderId: String,
		documentUri: String,
	): PhoneFolderDocument = withContext(Dispatchers.IO) {
		val authority = requireAuthority(folderId)
		val tree = Uri.parse(authority.treeUri)
		val target = Uri.parse(documentUri)
		requireInsideTree(tree, target)
		inspectDocument(authority, target)
	}

	suspend fun readText(
		folderId: String,
		documentUri: String,
	): String = withContext(Dispatchers.IO) {
		val document = inspect(folderId, documentUri)
		if (document.directory || !document.textLike) throw PhoneFolderException("not_a_text_file")
		if (document.sizeBytes != null && document.sizeBytes > MAX_TEXT_BYTES) throw PhoneFolderException("text_file_too_large")
		val output = ByteArrayOutputStream()
		try {
			resolver.openInputStream(Uri.parse(documentUri))?.use { input ->
				val buffer = ByteArray(COPY_BUFFER_BYTES)
				while (true) {
					val count = input.read(buffer)
					if (count < 0) break
					if (output.size().toLong() + count > MAX_TEXT_BYTES) throw PhoneFolderException("text_file_too_large")
					output.write(buffer, 0, count)
				}
			} ?: throw PhoneFolderException("document_unavailable")
			StandardCharsets.UTF_8
				.newDecoder()
				.onMalformedInput(CodingErrorAction.REPORT)
				.onUnmappableCharacter(CodingErrorAction.REPORT)
				.decode(ByteBuffer.wrap(output.toByteArray()))
				.toString()
		} catch (error: PhoneFolderException) {
			throw error
		} catch (error: Throwable) {
			throw PhoneFolderException("document_unreadable", error)
		}
	}

	suspend fun writeText(
		folderId: String,
		documentUri: String,
		expectedOriginal: String,
		text: String,
	) = withContext(Dispatchers.IO) {
		val document = inspect(folderId, documentUri)
		if (document.directory || !document.textLike) throw PhoneFolderException("not_a_text_file")
		if (!document.canWrite) throw PhoneFolderException("folder_read_only")
		val replacement = text.toByteArray(StandardCharsets.UTF_8)
		if (replacement.size > MAX_TEXT_BYTES) throw PhoneFolderException("text_file_too_large")
		val current = readText(folderId, documentUri)
		if (current != expectedOriginal) throw PhoneFolderException("document_changed")
		val original = current.toByteArray(StandardCharsets.UTF_8)
		try {
			writeAndSync(Uri.parse(documentUri), replacement)
		} catch (error: Throwable) {
			runCatching { writeAndSync(Uri.parse(documentUri), original) }
			throw PhoneFolderException("document_write_failed", error)
		}
	}

	suspend fun createDirectory(
		folderId: String,
		parentUri: String,
		name: String,
	): PhoneFolderDocument = create(folderId, parentUri, Document.MIME_TYPE_DIR, name)

	suspend fun createTextFile(
		folderId: String,
		parentUri: String,
		name: String,
		content: String,
	): PhoneFolderDocument {
		val bytes = content.toByteArray(StandardCharsets.UTF_8)
		if (bytes.size > MAX_TEXT_BYTES) throw PhoneFolderException("text_file_too_large")
		val created = create(folderId, parentUri, "text/plain", name)
		try {
			writeAndSync(Uri.parse(created.uri), bytes)
			return inspect(folderId, created.uri)
		} catch (error: Throwable) {
			runCatching { resolver.delete(Uri.parse(created.uri), null, null) }
			throw PhoneFolderException("document_write_failed", error)
		}
	}

	suspend fun rename(
		folderId: String,
		documentUri: String,
		name: String,
	): PhoneFolderDocument = withContext(Dispatchers.IO) {
		val authority = requireAuthority(folderId)
		val target = Uri.parse(documentUri)
		requireInsideTree(Uri.parse(authority.treeUri), target)
		val document = inspectDocument(authority, target)
		if (!document.canRename) throw PhoneFolderException("rename_unavailable")
		val safeName = runCatching { safePhoneDocumentName(name) }.getOrElse { throw PhoneFolderException("invalid_document_name", it) }
		val renamedResult =
			try {
				DocumentsContract.renameDocument(resolver, target, safeName)
					?: throw PhoneFolderException("rename_failed")
			} catch (error: PhoneFolderException) {
				throw error
			} catch (error: Throwable) {
				throw PhoneFolderException("rename_failed", error)
			}
		val renamed = normalizeDocumentUri(Uri.parse(authority.treeUri), renamedResult)
		requireInsideTree(Uri.parse(authority.treeUri), renamed)
		inspectDocument(authority, renamed)
	}

	suspend fun delete(
		folderId: String,
		documentUri: String,
	) = withContext(Dispatchers.IO) {
		val authority = requireAuthority(folderId)
		val target = Uri.parse(documentUri)
		val tree = Uri.parse(authority.treeUri)
		requireInsideTree(tree, target)
		if (target == rootDocumentUri(tree)) throw PhoneFolderException("cannot_delete_linked_root")
		val document = inspectDocument(authority, target)
		if (!document.canDelete) throw PhoneFolderException("delete_unavailable")
		try {
			if (!DocumentsContract.deleteDocument(resolver, target)) throw PhoneFolderException("delete_failed")
		} catch (error: PhoneFolderException) {
			throw error
		} catch (error: Throwable) {
			throw PhoneFolderException("delete_failed", error)
		}
	}

	fun openIntent(document: PhoneFolderDocument): Intent {
		if (document.directory) throw PhoneFolderException("not_a_file")
		val uri = Uri.parse(document.uri)
		return Intent(Intent.ACTION_VIEW).apply {
			setDataAndType(uri, document.mimeType)
			addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
			clipData = android.content.ClipData.newRawUri(document.displayName, uri)
		}
	}

	fun editIntent(document: PhoneFolderDocument): Intent {
		if (document.directory || !document.canWrite) throw PhoneFolderException("folder_read_only")
		val uri = Uri.parse(document.uri)
		return Intent(Intent.ACTION_EDIT).apply {
			setDataAndType(uri, document.mimeType)
			addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
			clipData = android.content.ClipData.newRawUri(document.displayName, uri)
		}
	}

	fun shareIntent(document: PhoneFolderDocument): Intent {
		if (document.directory) throw PhoneFolderException("not_a_file")
		val uri = Uri.parse(document.uri)
		return Intent(Intent.ACTION_SEND).apply {
			type = document.mimeType
			putExtra(Intent.EXTRA_STREAM, uri)
			addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
			clipData = android.content.ClipData.newRawUri(document.displayName, uri)
		}
	}

	private suspend fun create(
		folderId: String,
		parentUri: String,
		mimeType: String,
		name: String,
	): PhoneFolderDocument = withContext(Dispatchers.IO) {
		val authority = requireAuthority(folderId)
		val parent = Uri.parse(parentUri)
		requireInsideTree(Uri.parse(authority.treeUri), parent)
		val parentDocument = inspectDocument(authority, parent)
		if (!parentDocument.directory || !parentDocument.canCreate) throw PhoneFolderException("create_unavailable")
		val safeName = runCatching { safePhoneDocumentName(name) }.getOrElse { throw PhoneFolderException("invalid_document_name", it) }
		val created =
			try {
				DocumentsContract.createDocument(resolver, parent, mimeType, safeName)
					?: throw PhoneFolderException("create_failed")
			} catch (error: PhoneFolderException) {
				throw error
			} catch (error: Throwable) {
				throw PhoneFolderException("create_failed", error)
			}
		requireInsideTree(Uri.parse(authority.treeUri), created)
		inspectDocument(authority, created)
	}

	private fun requireAuthority(folderId: String): LinkedPhoneFolder {
		val record = records().firstOrNull { it.id == folderId } ?: throw PhoneFolderException("folder_not_linked")
		val permission = persistedPermission(record.treeUri)
		if (permission == null || !permission.isReadPermission) throw PhoneFolderException("folder_permission_lost")
		return record.copy(writable = permission.isWritePermission, state = PhoneFolderState.AVAILABLE, error = null)
	}

	private fun inspectRoot(
		tree: Uri,
		writable: Boolean,
	): PhoneFolderDocument = inspectDocument(
		LinkedPhoneFolder(folderId(tree.toString()), "Folder", tree.toString(), writable, 0),
		rootDocumentUri(tree),
	)

	private fun inspectDocument(
		authority: LinkedPhoneFolder,
		uri: Uri,
	): PhoneFolderDocument {
		try {
			resolver.query(uri, DOCUMENT_PROJECTION, null, null, null)?.use { cursor ->
				if (!cursor.moveToFirst()) throw PhoneFolderException("document_unavailable")
				return documentFromCursor(authority, uri.toString(), cursor)
			} ?: throw PhoneFolderException("document_unavailable")
		} catch (error: PhoneFolderException) {
			throw error
		} catch (error: Throwable) {
			throw PhoneFolderException("document_unavailable", error)
		}
	}

	private fun documentFromCursor(
		authority: LinkedPhoneFolder,
		uri: String,
		cursor: android.database.Cursor,
	): PhoneFolderDocument {
		val mimeType = cursor.requiredString(Document.COLUMN_MIME_TYPE)
		val flags = cursor.optionalLong(Document.COLUMN_FLAGS) ?: 0L
		val writable = authority.writable
		return PhoneFolderDocument(
			folderId = authority.id,
			uri = uri,
			displayName = safeProviderDisplayName(cursor.requiredString(Document.COLUMN_DISPLAY_NAME)),
			mimeType = mimeType,
			sizeBytes = cursor.optionalLong(Document.COLUMN_SIZE)?.takeIf { it >= 0 },
			modifiedAt = cursor.optionalLong(Document.COLUMN_LAST_MODIFIED)?.takeIf { it > 0 },
			directory = mimeType == Document.MIME_TYPE_DIR,
			canWrite = writable && flags and Document.FLAG_SUPPORTS_WRITE.toLong() != 0L,
			canCreate = writable && flags and Document.FLAG_DIR_SUPPORTS_CREATE.toLong() != 0L,
			canRename = writable && flags and Document.FLAG_SUPPORTS_RENAME.toLong() != 0L,
			canDelete = writable && flags and Document.FLAG_SUPPORTS_DELETE.toLong() != 0L,
		)
	}

	private fun takeDurablePermission(
		uri: Uri,
		grantedFlags: Int,
	): Int {
		val read = Intent.FLAG_GRANT_READ_URI_PERMISSION
		val write = Intent.FLAG_GRANT_WRITE_URI_PERMISSION
		if (grantedFlags and read == 0) throw PhoneFolderException("persistable_permission_required")
		val requested = read or (grantedFlags and write)
		try {
			resolver.takePersistableUriPermission(uri, requested)
		} catch (_: SecurityException) {
			try {
				resolver.takePersistableUriPermission(uri, read)
			} catch (error: Throwable) {
				throw PhoneFolderException("persistable_permission_required", error)
			}
		}
		val permission = persistedPermission(uri.toString())
		if (permission == null || !permission.isReadPermission) throw PhoneFolderException("persistable_permission_required")
		return read or (if (permission.isWritePermission) write else 0)
	}

	private fun persistedPermission(uri: String) =
		resolver.persistedUriPermissions.firstOrNull { permission -> permission.uri.toString() == uri }

	private fun releasePermission(uri: Uri): Boolean {
		val current = persistedPermission(uri.toString()) ?: return true
		val flags =
			(if (current.isReadPermission) Intent.FLAG_GRANT_READ_URI_PERMISSION else 0) or
				(if (current.isWritePermission) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0)
		return flags == 0 || runCatching { resolver.releasePersistableUriPermission(uri, flags); true }.getOrDefault(false)
	}

	private fun requireInsideTree(
		tree: Uri,
		target: Uri,
	) {
		validateTreeUri(tree)
		if (target.scheme != ContentResolver.SCHEME_CONTENT || target.authority != tree.authority) {
			throw PhoneFolderException("document_outside_linked_folder")
		}
		val treeId = runCatching { DocumentsContract.getTreeDocumentId(tree) }.getOrNull()
		val targetTreeId = runCatching { DocumentsContract.getTreeDocumentId(target) }.getOrNull()
		if (treeId.isNullOrBlank() || targetTreeId != treeId) throw PhoneFolderException("document_outside_linked_folder")
		val root = rootDocumentUri(tree)
		if (target == root) return
		val child = runCatching { DocumentsContract.isChildDocument(resolver, root, target) }.getOrDefault(false)
		if (!child) throw PhoneFolderException("document_outside_linked_folder")
	}

	private fun normalizeDocumentUri(
		tree: Uri,
		document: Uri,
	): Uri {
		if (document.scheme != ContentResolver.SCHEME_CONTENT || document.authority != tree.authority) {
			throw PhoneFolderException("document_outside_linked_folder")
		}
		return if (runCatching { DocumentsContract.getTreeDocumentId(document) }.getOrNull() == DocumentsContract.getTreeDocumentId(tree)) {
			document
		} else {
			val documentId = runCatching { DocumentsContract.getDocumentId(document) }.getOrNull()
				?: throw PhoneFolderException("document_outside_linked_folder")
			DocumentsContract.buildDocumentUriUsingTree(tree, documentId)
		}
	}

	private fun records(): List<LinkedPhoneFolder> {
		val raw = store.loadResult(STORE_KEY).getOrElse { throw PhoneFolderException("folder_state_unreadable", it) } ?: return emptyList()
		return try {
			Json.parseToJsonElement(raw).jsonArray.mapNotNull { value ->
				val row = value.jsonObject
				val uri = row.string("treeUri") ?: return@mapNotNull null
				validateTreeUri(Uri.parse(uri))
				val id = row.string("id") ?: return@mapNotNull null
				if (id != folderId(uri)) return@mapNotNull null
				LinkedPhoneFolder(
					id = id,
					displayName = safeProviderDisplayName(row.string("displayName") ?: "Folder"),
					treeUri = uri,
					writable = false,
					linkedAt = row["linkedAt"]?.jsonPrimitive?.longOrNull?.takeIf { it > 0 } ?: return@mapNotNull null,
				)
			}.distinctBy(LinkedPhoneFolder::id)
		} catch (error: Throwable) {
			throw PhoneFolderException("folder_state_unreadable", error)
		}
	}

	private fun writeRecords(records: List<LinkedPhoneFolder>) {
		if (records.isEmpty()) {
			store.save(STORE_KEY, null)
			return
		}
		val payload = buildJsonArray {
			records.sortedBy(LinkedPhoneFolder::linkedAt).forEach { record ->
				add(buildJsonObject {
					put("id", record.id)
					put("displayName", record.displayName)
					put("treeUri", record.treeUri)
					put("linkedAt", record.linkedAt)
				})
			}
		}
		store.save(STORE_KEY, payload.toString())
	}

	private fun writeAndSync(
		uri: Uri,
		bytes: ByteArray,
	) {
		val descriptor = resolver.openFileDescriptor(uri, "rwt") ?: throw PhoneFolderException("document_unavailable")
		android.os.ParcelFileDescriptor.AutoCloseOutputStream(descriptor).use { output ->
			output.write(bytes)
			output.fd.sync()
		}
	}

	companion object {
		private const val STORE_KEY = "phone-folder-grants-v1"
		private const val MAX_DIRECTORY_ENTRIES = 10_000
		const val MAX_TEXT_BYTES = 2L * 1024 * 1024
		private const val COPY_BUFFER_BYTES = 64 * 1024
		private val DOCUMENT_PROJECTION =
			arrayOf(
				Document.COLUMN_DOCUMENT_ID,
				Document.COLUMN_DISPLAY_NAME,
				Document.COLUMN_MIME_TYPE,
				Document.COLUMN_FLAGS,
				Document.COLUMN_SIZE,
				Document.COLUMN_LAST_MODIFIED,
			)

		fun clear(context: Context): Boolean {
			val access = PhoneFolderAccess(context)
			val storedTrees = runCatching { access.records().map(LinkedPhoneFolder::treeUri).toSet() }.getOrDefault(emptySet())
			val permissionsCleared =
				access.resolver.persistedUriPermissions
				.filter { permission -> permission.uri.toString() in storedTrees || DocumentsContract.isTreeUri(permission.uri) }
				.all { permission -> access.releasePermission(permission.uri) }
			val recordCleared = runCatching { access.store.save(STORE_KEY, null); true }.getOrDefault(false)
			return permissionsCleared && recordCleared
		}
	}
}

internal fun safePhoneDocumentName(value: String): String {
	val trimmed = value.trim()
	require(
		trimmed.isNotEmpty() &&
			trimmed != "." &&
			trimmed != ".." &&
			trimmed.length <= 160 &&
			trimmed.none { it == '/' || it == '\\' || it.code < 32 || it.code == 127 },
	) { "Document name is invalid" }
	return trimmed
}

internal fun phoneDocumentIsTextLike(
	name: String,
	mimeType: String,
): Boolean {
	if (mimeType.startsWith("text/")) return true
	if (mimeType in TEXT_MIME_TYPES) return true
	return name.substringAfterLast('.', "").lowercase() in TEXT_EXTENSIONS
}

fun phoneFolderErrorMessage(
	error: Throwable,
	fallback: String,
): String =
	when ((error as? PhoneFolderException)?.reason) {
		"folder_permission_lost", "persistable_permission_required" -> "Android no longer grants access. Choose the folder again."
		"folder_read_only", "create_unavailable" -> "This folder is read-only."
		"document_outside_linked_folder" -> "That item is outside the linked folder."
		"text_file_too_large" -> "Text files larger than 2 MB open in another app."
		"not_a_text_file" -> "This file cannot be edited as text."
		"rename_unavailable" -> "This storage provider does not allow renaming that item."
		"delete_unavailable" -> "This storage provider does not allow deleting that item."
		"document_write_failed" -> "The file could not be saved; Clara restored its previous contents where possible."
		"document_changed" -> "This file changed outside Clara. Review both versions before replacing it."
		"document_unreadable" -> "This file is not valid UTF-8 text. Open it in another app instead."
		"invalid_document_name" -> "Use a single name without slashes or control characters."
		"create_failed" -> "Android could not create that item."
		"rename_failed" -> "Android could not rename that item."
		"delete_failed" -> "Android could not delete that item."
		"folder_unavailable", "document_unavailable" -> "Android could not open that item. It may have moved or been deleted."
		"folder_state_unreadable" -> "Linked-folder settings could not be authenticated. Unlink and choose the folders again."
		else -> error.message?.takeIf { it.isNotBlank() && error !is IllegalArgumentException } ?: fallback
	}

private fun validateTreeUri(uri: Uri) {
	if (uri.scheme != ContentResolver.SCHEME_CONTENT || uri.authority.isNullOrBlank() || !DocumentsContract.isTreeUri(uri)) {
		throw PhoneFolderException("invalid_tree_uri")
	}
	val treeId = runCatching { DocumentsContract.getTreeDocumentId(uri) }.getOrNull()
	if (treeId.isNullOrBlank()) throw PhoneFolderException("invalid_tree_uri")
}

private fun rootDocumentUri(tree: Uri): Uri =
	DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))

private fun folderId(uri: String): String =
	MessageDigest
		.getInstance("SHA-256")
		.digest(uri.toByteArray(StandardCharsets.UTF_8))
		.joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }

private fun safeProviderDisplayName(value: String): String =
	value.trim().filterNot { it.code < 32 || it.code == 127 }.take(160).ifBlank { "Folder" }

private fun android.database.Cursor.requiredString(column: String): String {
	val index = getColumnIndex(column)
	if (index < 0 || isNull(index)) throw PhoneFolderException("invalid_document_metadata")
	return getString(index)?.takeIf(String::isNotBlank) ?: throw PhoneFolderException("invalid_document_metadata")
}

private fun android.database.Cursor.optionalLong(column: String): Long? {
	val index = getColumnIndex(column)
	return if (index < 0 || isNull(index)) null else getLong(index)
}

private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.content

private val TEXT_MIME_TYPES =
	setOf(
		"application/json",
		"application/ld+json",
		"application/xml",
		"application/javascript",
		"application/x-yaml",
		"application/toml",
	)

private val TEXT_EXTENSIONS =
	setOf(
		"txt", "md", "markdown", "json", "jsonl", "xml", "yaml", "yml", "toml", "csv", "tsv", "log",
		"kt", "kts", "java", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "php", "sh", "bash", "zsh",
		"css", "scss", "html", "htm", "sql", "ini", "conf", "cfg", "properties",
	)
