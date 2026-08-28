package clara.app.system.files

import android.database.Cursor
import android.database.MatrixCursor
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import java.io.File
import java.io.FileNotFoundException

class TestDocumentsProvider : DocumentsProvider() {
	override fun onCreate(): Boolean {
		root().mkdirs()
		return true
	}

	override fun queryRoots(projection: Array<out String>?): Cursor =
		MatrixCursor(projection ?: ROOT_PROJECTION).apply {
			newRow()
				.add(Root.COLUMN_ROOT_ID, ROOT_ID)
				.add(Root.COLUMN_DOCUMENT_ID, ROOT_ID)
				.add(Root.COLUMN_TITLE, "Clara test files")
				.add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_CREATE or Root.FLAG_SUPPORTS_IS_CHILD)
				.add(Root.COLUMN_MIME_TYPES, "*/*")
		}

	override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor =
		MatrixCursor(projection ?: DOCUMENT_PROJECTION).apply { include(documentId) }

	override fun queryChildDocuments(
		parentDocumentId: String,
		projection: Array<out String>?,
		sortOrder: String?,
	): Cursor =
		MatrixCursor(projection ?: DOCUMENT_PROJECTION).apply {
			fileFor(parentDocumentId).listFiles()?.sortedBy(File::getName)?.forEach { child -> include(idFor(child)) }
		}

	override fun openDocument(
		documentId: String,
		mode: String,
		signal: CancellationSignal?,
	): ParcelFileDescriptor {
		val file = fileFor(documentId)
		if (!file.isFile) throw FileNotFoundException(documentId)
		return ParcelFileDescriptor.open(file, ParcelFileDescriptor.parseMode(mode))
	}

	override fun createDocument(parentDocumentId: String, mimeType: String, displayName: String): String {
		val parent = fileFor(parentDocumentId)
		if (!parent.isDirectory) throw FileNotFoundException(parentDocumentId)
		val child = File(parent, displayName)
		if (child.exists()) throw FileNotFoundException("duplicate")
		val created = if (mimeType == Document.MIME_TYPE_DIR) child.mkdir() else child.createNewFile()
		if (!created) throw FileNotFoundException("create")
		return idFor(child)
	}

	override fun renameDocument(documentId: String, displayName: String): String {
		val source = fileFor(documentId)
		val target = File(source.parentFile, displayName)
		if (!source.renameTo(target)) throw FileNotFoundException("rename")
		return idFor(target)
	}

	override fun deleteDocument(documentId: String) {
		val file = fileFor(documentId)
		if (file == root() || !file.deleteRecursively()) throw FileNotFoundException("delete")
	}

	override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean {
		val parent = fileFor(parentDocumentId).canonicalFile.toPath()
		val child = fileFor(documentId).canonicalFile.toPath()
		return child != parent && child.startsWith(parent)
	}

	private fun MatrixCursor.include(documentId: String) {
		val file = fileFor(documentId)
		if (!file.exists()) throw FileNotFoundException(documentId)
		val mime = if (file.isDirectory) Document.MIME_TYPE_DIR else mimeFor(file.name)
		var flags = Document.FLAG_SUPPORTS_RENAME or Document.FLAG_SUPPORTS_DELETE
		if (file.isDirectory) flags = flags or Document.FLAG_DIR_SUPPORTS_CREATE
		else flags = flags or Document.FLAG_SUPPORTS_WRITE
		newRow()
			.add(Document.COLUMN_DOCUMENT_ID, documentId)
			.add(Document.COLUMN_DISPLAY_NAME, if (file == root()) "Selected files" else file.name)
			.add(Document.COLUMN_MIME_TYPE, mime)
			.add(Document.COLUMN_FLAGS, flags)
			.add(Document.COLUMN_SIZE, if (file.isFile) file.length() else null)
			.add(Document.COLUMN_LAST_MODIFIED, file.lastModified())
	}

	private fun fileFor(documentId: String): File {
		if (documentId == ROOT_ID) return root()
		if (!documentId.startsWith("$ROOT_ID/") || documentId.contains("..") || documentId.contains('\\')) {
			throw FileNotFoundException(documentId)
		}
		val file = File(root(), documentId.removePrefix("$ROOT_ID/")).canonicalFile
		if (!file.toPath().startsWith(root().canonicalFile.toPath())) throw FileNotFoundException(documentId)
		return file
	}

	private fun idFor(file: File): String {
		val canonical = file.canonicalFile
		val base = root().canonicalFile
		return if (canonical == base) ROOT_ID else "$ROOT_ID/${canonical.relativeTo(base).invariantSeparatorsPath}"
	}

	private fun root(): File = File(checkNotNull(context).cacheDir, "phone-folder-provider")

	private fun mimeFor(name: String): String =
		when (name.substringAfterLast('.', "").lowercase()) {
			"txt", "md" -> "text/plain"
			"json" -> "application/json"
			else -> "application/octet-stream"
		}

	companion object {
		const val ROOT_ID = "root"
		private val ROOT_PROJECTION = arrayOf(Root.COLUMN_ROOT_ID, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_TITLE, Root.COLUMN_FLAGS, Root.COLUMN_MIME_TYPES)
		private val DOCUMENT_PROJECTION =
			arrayOf(
				Document.COLUMN_DOCUMENT_ID,
				Document.COLUMN_DISPLAY_NAME,
				Document.COLUMN_MIME_TYPE,
				Document.COLUMN_FLAGS,
				Document.COLUMN_SIZE,
				Document.COLUMN_LAST_MODIFIED,
			)
	}
}
