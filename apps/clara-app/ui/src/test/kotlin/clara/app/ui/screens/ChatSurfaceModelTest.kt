package clara.app.ui.screens

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ChatSurfaceModelTest {
	@Test
	fun `chat settings combine configured model health options and context window`() {
		val settings = Json.parseToJsonElement("""{"device":{"defaultModel":"model-a"},"userPreferences":{"contextSize":8192}}""").jsonObject
		val health = Json.parseToJsonElement("""{"llm":{"models":["model-b","model-a"],"modelContexts":{"model-a":32768}}}""").jsonObject

		assertEquals(ChatSettingsState(listOf("model-a", "model-b"), "model-a", 8_192), parseChatSettings(settings, health))
		assertEquals("1,234 of 8,192 tokens", formatChatContext(1_234, 8_192))
		assertEquals("Reported after Clara's next reply", formatChatContext(null, 8_192))
	}

	@Test
	fun `session reactions retain only supported numeric entries`() {
		val payload = Json.parseToJsonElement(
			"""{"42":"thumbs_up","43":"heart","44":"unknown","bad":"thumbs_down"}""",
		)

		assertEquals(mapOf(42 to "thumbs_up", 43 to "heart"), parseSessionReactions(payload))
	}

	@Test
	fun `tool details pretty print structured json`() {
		assertEquals(
			listOf("{", "    \"query\": \"clara\",", "    \"limit\": 5", "}").joinToString("\n"),
			formatToolDetail("""{"query":"clara","limit":5}"""),
		)
	}

	@Test
	fun `tool details preserve non-json output without surrounding whitespace`() {
		assertEquals("Search completed\n2 matches", formatToolDetail("  Search completed\n2 matches  "))
	}

	@Test
	fun `composer blocks a second session without trusting stale run rows`() {
		val runningA = buildJsonObject { put("id", "run-a"); put("ref_id", "a"); put("status", "running") }
		val staleRunningB = buildJsonObject { put("id", "run-b"); put("ref_id", "b"); put("status", "running") }
		assertEquals(true, hasRunningChatOutside("b", listOf(runningA), emptyMap()) { false })
		assertEquals(true, hasRunningChatOutside("b", emptyList(), mapOf("a" to "run-a")) { false })
		assertEquals(false, hasRunningChatOutside("b", listOf(staleRunningB), emptyMap()) { it == "run-b" })
		assertEquals(false, hasRunningChatOutside("a", listOf(runningA), mapOf("a" to "run-a")) { false })
	}
}
