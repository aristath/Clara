package clara.app.ui.screens

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ArtifactsModelTest {
	@Test
	fun `parser preserves image metadata and rejects malformed entries`() {
		val items =
			parseArtifacts(
				buildJsonArray {
					add(
						buildJsonObject {
							put("id", "image-1")
							put("filename", "garden.png")
							put("mimeType", "image/png")
							put("sizeBytes", 1200)
							put("width", 800)
							put("height", 600)
							put("source", "camera")
							put("createdAt", 99)
						},
					)
					add(buildJsonObject { put("id", "not-image"); put("filename", "notes.txt"); put("mimeType", "text/plain"); put("sizeBytes", 2) })
					add(JsonNull)
				},
			)

		assertEquals(1, items.size)
		assertEquals("garden.png", items.single().filename)
		assertEquals(800, items.single().width)
		assertEquals("camera", items.single().source)
	}

	@Test
	fun `search includes filename source and mime type`() {
		val items =
			listOf(
				ArtifactItem("1", "Garden.PNG", "image/png", 1, 10, 10, "camera", 1),
				ArtifactItem("2", "diagram.webp", "image/webp", 1, 10, 10, "generated", 2),
			)

		assertEquals("Garden.PNG", items.filteredArtifacts("garden").single().filename)
		assertEquals("diagram.webp", items.filteredArtifacts("generated").single().filename)
		assertEquals(2, items.filteredArtifacts("image").size)
	}

	@Test
	fun `preview safety rejects svg and extreme decoded dimensions`() {
		assertFalse(ArtifactItem("1", "vector.svg", "image/svg+xml", 10, null, null, null, 0).canDecodePreview())
		assertFalse(ArtifactItem("2", "huge.png", "image/png", 10, 100_000, 100_000, null, 0).canDecodePreview())
		assertTrue(ArtifactItem("3", "photo.jpg", "image/jpeg", 10, 4000, 3000, null, 0).canDecodePreview())
	}

	@Test
	fun `preview sample is a power of two that bounds ordinary photos`() {
		assertEquals(1, previewSampleSize(800, 600))
		assertEquals(4, previewSampleSize(6000, 4000))
		assertEquals(1, previewSampleSize(0, 0))
	}
}
