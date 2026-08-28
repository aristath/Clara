package clara.app.ui.screens

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class FilesModelTest {
	@Test
	fun `listing parser preserves folders files and nullable metadata`() {
		val listing =
			parseWorkspaceListing(
				buildJsonObject {
					put("path", "notes")
					put("parentPath", "")
					put(
						"entries",
						buildJsonArray {
							add(
								buildJsonObject {
									put("name", "archive")
									put("path", "notes/archive")
									put("type", "dir")
									put("sizeBytes", JsonNull)
									put("updatedAt", "2026-08-24T10:00:00Z")
									put("extension", "")
									put("textLike", false)
									put("image", false)
								},
							)
							add(
								buildJsonObject {
									put("name", "today.md")
									put("path", "notes/today.md")
									put("type", "file")
									put("sizeBytes", 42)
									put("extension", ".md")
									put("textLike", true)
									put("image", false)
								},
							)
						},
					)
				},
			)

		assertEquals("notes", listing?.path)
		assertEquals("", listing?.parentPath)
		assertTrue(listing!!.entries.first().directory)
		assertNull(listing.entries.first().sizeBytes)
		assertEquals(42, listing.entries.last().sizeBytes)
		assertTrue(listing.entries.last().textLike)
		assertEquals(listing.entries.last(), parseWorkspaceEntry((buildJsonObject {
			put("name", "today.md"); put("path", "notes/today.md"); put("type", "file"); put("sizeBytes", 42)
			put("extension", ".md"); put("textLike", true); put("image", false)
		})))
	}

	@Test
	fun `content parser keeps truncation and type semantics`() {
		val content =
			parseWorkspaceContent(
				buildJsonObject {
					put("path", "notes/today.md")
					put("name", "today.md")
					put("sizeBytes", 2_000_000)
					put("updatedAt", "now")
					put("mimeType", "text/plain")
					put("textLike", true)
					put("image", false)
					put("content", "Today")
					put("truncated", true)
				},
			)

		assertEquals("Today", content?.content)
		assertTrue(content?.truncated == true)
		assertFalse(content?.image == true)
	}

	@Test
	fun `search is case insensitive and blank shows all`() {
		val listing =
			WorkspaceListing(
				"",
				null,
				listOf(
					WorkspaceEntry("Notes", "Notes", true, null, null, "", false, false),
					WorkspaceEntry("photo.PNG", "photo.PNG", false, 2, null, ".png", false, true),
				),
			)

		assertEquals(2, listing.filtered(" ").size)
		assertEquals("photo.PNG", listing.filtered("png").single().name)
	}

	@Test
	fun `child path accepts one safe segment only`() {
		assertEquals("notes/today.md", workspaceChildPath("notes", " today.md "))
		assertEquals("notes", workspaceChildPath("", "notes"))
		assertThrows(IllegalArgumentException::class.java) { workspaceChildPath("notes", "../secret") }
		assertThrows(IllegalArgumentException::class.java) { workspaceChildPath("notes", "..") }
		assertThrows(IllegalArgumentException::class.java) { workspaceChildPath("notes", "") }
	}

	@Test
	fun `optimistic mutations preserve directory order and handle moves`() {
		val directory = WorkspaceEntry("Archive", "notes/Archive", true, null, null, "", false, false)
		val file = WorkspaceEntry("today.md", "notes/today.md", false, 5, null, ".md", true, false)
		val listing = WorkspaceListing("notes", "", listOf(file))

		val created = listing.apply(WorkspaceMutation.Create(directory))
		assertEquals(listOf("Archive", "today.md"), created.entries.map { it.name })
		val renamed = created.apply(WorkspaceMutation.Rename("notes/today.md", "notes/Tomorrow.md"))
		assertEquals("Tomorrow.md", renamed.entries.last().name)
		val moved = renamed.apply(WorkspaceMutation.Rename("notes/Tomorrow.md", "archive/Tomorrow.md"))
		assertEquals(listOf("Archive"), moved.entries.map { it.name })
		assertTrue(moved.apply(WorkspaceMutation.Delete("notes/Archive")).entries.isEmpty())
	}

	@Test
	fun `workspace destination accepts nested relative paths only`() {
		assertEquals("archive/today.md", normalizeWorkspacePath("@/archive/today.md"))
		assertThrows(IllegalArgumentException::class.java) { normalizeWorkspacePath("/etc/passwd") }
		assertThrows(IllegalArgumentException::class.java) { normalizeWorkspacePath("notes/../secret") }
		assertThrows(IllegalArgumentException::class.java) { normalizeWorkspacePath("notes//secret") }
	}

	@Test
	fun `workspace create and rename drafts survive durable round trips`() {
		val target = WorkspaceCreateTarget(CreateKind.FILE, "notes")
		val draft = WorkspaceCreateDraft("today.md", "# Today\n")
		val entry = WorkspaceEntry("old.md", "notes/old.md", false, 7, "now", ".md", true, false)

		assertEquals(target, parseStoredWorkspaceCreateTarget(storedWorkspaceCreateTarget(target)))
		assertEquals(draft, parseStoredWorkspaceCreateDraft(storedWorkspaceCreateDraft(draft)))
		assertEquals(entry, parseStoredWorkspaceEntry(storedWorkspaceEntry(entry)))
		assertEquals("file:create:FILE:notes", workspaceCreateDraftKey(target))
		assertEquals("file:rename:notes/old.md", workspaceRenameDraftKey(entry.path))
		assertNull(parseStoredWorkspaceCreateTarget("{broken"))
		assertNull(parseStoredWorkspaceCreateDraft("{broken"))
		assertNull(parseStoredWorkspaceEntry("{broken"))
	}
}
