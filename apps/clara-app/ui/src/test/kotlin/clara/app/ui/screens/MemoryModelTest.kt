package clara.app.ui.screens

import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class MemoryModelTest {
	@Test
	fun `parses complete memory page and stats`() {
		val page =
			parseMemoryPage(
				buildJsonObject {
					put("total", 26); put("source", "sqlite-vec")
					put("items", buildJsonArray { add(buildJsonObject {
						put("id", "m1"); put("content", "John prefers directness")
						put("tags", buildJsonArray { add(JsonPrimitive("profile")); add(JsonPrimitive("preference")) })
						put("metadata", buildJsonObject { put("source", "conversation") })
						put("created_at", 10L); put("last_seen_at", 20L); put("salience", 0.8); put("version", 2)
					}) })
				},
			)
		val stats = parseMemoryStats(buildJsonObject { put("totalMemories", 26); put("recentMemories", 4); put("avgSalience", "0.72"); put("backend", "sqlite-vec") })

		assertEquals(26, page?.total)
		assertEquals(listOf("profile", "preference"), page?.items?.single()?.tags)
		assertEquals("conversation", page?.items?.single()?.metadata?.get("source")?.toString()?.trim('"'))
		assertEquals(0.8, page?.items?.single()?.salience)
		assertEquals("sqlite-vec", stats?.backend)
	}

	@Test
	fun `draft validates metadata and emits normalized Core payload`() {
		assertEquals("Memory content is required", MemoryDraft().validationError())
		assertEquals("Metadata must be a JSON object", MemoryDraft("Remember", metadata = "[]").validationError())
		val draft = MemoryDraft("  Remember this  ", "profile, profile, important", "{\"source\":\"phone\"}")

		assertNull(draft.validationError())
		val payload = draft.payload("m1")
		assertEquals("Remember this", payload["content"]?.toString()?.trim('"'))
		assertEquals("[\"profile\",\"important\"]", payload["tags"].toString())
		assertTrue(payload["metadata"] is kotlinx.serialization.json.JsonObject)
	}

	@Test
	fun `pagination has a stable empty page and rounds up`() {
		assertEquals(1, memoryPageCount(0, 25))
		assertEquals(1, memoryPageCount(25, 25))
		assertEquals(2, memoryPageCount(26, 25))
	}
}
