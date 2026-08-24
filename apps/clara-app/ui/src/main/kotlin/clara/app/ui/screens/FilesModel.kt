package clara.app.ui.screens

import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.long
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonObject

data class WorkspaceEntry(
	val name: String,
	val path: String,
	val directory: Boolean,
	val sizeBytes: Long?,
	val updatedAt: String?,
	val extension: String,
	val textLike: Boolean,
	val image: Boolean,
)

data class WorkspaceListing(
	val path: String,
	val parentPath: String?,
	val entries: List<WorkspaceEntry>,
)

data class WorkspaceContent(
	val path: String,
	val name: String,
	val sizeBytes: Long,
	val updatedAt: String,
	val mimeType: String,
	val textLike: Boolean,
	val image: Boolean,
	val content: String,
	val truncated: Boolean,
)

sealed interface WorkspaceMutation {
	data class Create(
		val entry: WorkspaceEntry,
	) : WorkspaceMutation

	data class Rename(
		val fromPath: String,
		val toPath: String,
	) : WorkspaceMutation

	data class Delete(
		val path: String,
	) : WorkspaceMutation
}

fun parseWorkspaceListing(value: JsonObject?): WorkspaceListing? {
	value ?: return null
	val path = value.string("path") ?: return null
	val entries =
		value.arrayValue("entries")?.mapNotNull { element -> parseWorkspaceEntry(element as? JsonObject) }.orEmpty()
	return WorkspaceListing(path, value.string("parentPath"), entries)
}

fun parseWorkspaceEntry(entry: JsonObject?): WorkspaceEntry? {
	entry ?: return null
	val name = entry.string("name") ?: return null
	val entryPath = entry.string("path") ?: return null
	val type = entry.string("type") ?: return null
	if (type != "file" && type != "dir") return null
	return WorkspaceEntry(
		name = name,
		path = entryPath,
		directory = type == "dir",
		sizeBytes = entry.long("sizeBytes"),
		updatedAt = entry.string("updatedAt"),
		extension = entry.string("extension").orEmpty(),
		textLike = entry.bool("textLike") ?: false,
		image = entry.bool("image") ?: false,
	)
}

fun parseWorkspaceContent(value: JsonObject?): WorkspaceContent? {
	value ?: return null
	return WorkspaceContent(
		path = value.string("path") ?: return null,
		name = value.string("name") ?: return null,
		sizeBytes = value.long("sizeBytes") ?: return null,
		updatedAt = value.string("updatedAt").orEmpty(),
		mimeType = value.string("mimeType") ?: "text/plain; charset=utf-8",
		textLike = value.bool("textLike") ?: false,
		image = value.bool("image") ?: false,
		content = value.string("content").orEmpty(),
		truncated = value.bool("truncated") ?: false,
	)
}

fun WorkspaceListing.filtered(query: String): List<WorkspaceEntry> {
	val needle = query.trim()
	return if (needle.isEmpty()) entries else entries.filter { it.name.contains(needle, ignoreCase = true) }
}

fun WorkspaceListing.apply(mutation: WorkspaceMutation): WorkspaceListing =
	when (mutation) {
		is WorkspaceMutation.Create ->
			if (mutation.entry.path.substringBeforeLast('/', "") != path || entries.any { it.path == mutation.entry.path }) {
				this
			} else {
				copy(entries = (entries + mutation.entry).workspaceSorted())
			}
		is WorkspaceMutation.Rename -> {
			val renamed = entries.firstOrNull { it.path == mutation.fromPath } ?: return this
			val destinationParent = mutation.toPath.substringBeforeLast('/', "")
			if (destinationParent != path) {
				copy(entries = entries.filterNot { it.path == mutation.fromPath })
			} else {
				copy(
					entries =
						entries.map { entry ->
							if (entry.path == mutation.fromPath) {
								entry.copy(name = mutation.toPath.substringAfterLast('/'), path = mutation.toPath)
							} else {
								entry
							}
						}.workspaceSorted(),
				)
			}
		}
		is WorkspaceMutation.Delete -> copy(entries = entries.filterNot { it.path == mutation.path })
	}

fun workspaceChildPath(
	parent: String,
	name: String,
): String {
	val cleanName = name.trim()
	if (cleanName.isEmpty()) throw IllegalArgumentException("A name is required")
	if (cleanName == "." || cleanName == ".." || cleanName.any { it == '/' || it == '\\' || it.code < 32 }) {
		throw IllegalArgumentException("Names cannot contain slashes or path segments")
	}
	return if (parent.isBlank()) cleanName else "${parent.trimEnd('/')}/$cleanName"
}

fun normalizeWorkspacePath(value: String): String {
	val clean = value.trim().removePrefix("@/")
	if (clean.isEmpty()) throw IllegalArgumentException("A destination path is required")
	if (clean.startsWith('/') || clean.contains('\\')) throw IllegalArgumentException("The path must stay inside Clara's workspace")
	val segments = clean.split('/')
	if (segments.any { it.isBlank() || it == "." || it == ".." || it.any { character -> character.code < 32 } }) {
		throw IllegalArgumentException("The path contains an invalid segment")
	}
	return segments.joinToString("/")
}

private fun List<WorkspaceEntry>.workspaceSorted(): List<WorkspaceEntry> =
	sortedWith(compareByDescending<WorkspaceEntry> { it.directory }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.name })
