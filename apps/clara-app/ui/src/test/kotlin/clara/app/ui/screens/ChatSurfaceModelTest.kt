package clara.app.ui.screens

import clara.app.system.chat.ChatWriteFailure
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ChatSurfaceModelTest {
	@Test
	fun `context summary divider describes preserved raw history`() {
		assertEquals("Earlier context compacted · 12 messages preserved", contextSummaryLabel(12))
	}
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
	fun `composer only blocks while this chat send is awaiting acknowledgement`() {
		assertEquals(true, isComposerBlocked(chatStartPending = true))
		assertEquals(false, isComposerBlocked(chatStartPending = false))
	}

	@Test
	fun `chat write failures distinguish contention storage and disk errors`() {
		assertEquals(
			"Clara is updating local chat history. Your message is still here; try again in a moment.",
			chatWriteFailureMessage(ChatWriteFailure.DATABASE_BUSY, "message"),
		)
		assertEquals(
			"This phone is out of storage, so Clara couldn’t save your draft.",
			chatWriteFailureMessage(ChatWriteFailure.STORAGE_FULL, "draft"),
		)
		assertEquals(
			"Android couldn’t write Clara’s local data. Your attachment is still here; try again.",
			chatWriteFailureMessage(ChatWriteFailure.DISK_IO, "attachment"),
		)
	}
}
