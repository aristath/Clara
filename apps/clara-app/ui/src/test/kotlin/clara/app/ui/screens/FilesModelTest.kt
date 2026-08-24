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
}
