package clara.app.system.chat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ChatContentTest {
	@Test
	fun `active context summaries become ordered divider messages`() {
		val rows = mapOf(
			"summary" to """{"id":"s1:90","session_id":"s1","summary_message_id":90,"covered_through_message_id":12,"source_message_count":12,"hierarchy_level":1,"created_at":100}""",
		)
		val messages = contextSummaryMessages(rows, "s1")
		assertEquals(1, messages.size)
		assertEquals(12L, messages.single().orderId)
		assertEquals(ChatContextSummary(90, 12, 12L, 1), messages.single().contextSummary)
	}
	@Test
	fun `round trips durable untrusted Android context drafts`() {
		val contexts =
			listOf(
				ChatPart.ExternalContext(
					source = "android_share",
					label = "agenda.ics",
					packageName = "com.example.calendar",
					uri = "@/Incoming/Android/agenda.ics",
					text = "Shared calendar file",
					capturedAt = 1_725_000_000_000,
					mimeType = "text/calendar",
					sizeBytes = 4_096,
				),
			)

		assertEquals(contexts, decodeExternalContextDraft(encodeExternalContextDraft(contexts)))
	}

	@Test
	fun `rejects malformed external context drafts`() {
		assertEquals(emptyList(), decodeExternalContextDraft("""[{"type":"external_context","label":"Missing source"}]"""))
		assertEquals(emptyList(), decodeExternalContextDraft("not-json"))
	}

	@Test
	fun `encodes uploaded images in the shared message envelope`() {
		val image = ChatPart.Image("asset-1", "receipt.png", "image/png", "Receipt", 1200, 800, 42_000)

		val encoded = encodedChatContent("Please read this", listOf(image))
		val parts = Json.parseToJsonElement(encoded).jsonObject["parts"]!!.jsonArray

		assertEquals("Please read this", parts[0].jsonObject["text"]!!.jsonPrimitive.content)
		assertEquals("asset-1", parts[1].jsonObject["assetId"]!!.jsonPrimitive.content)
		assertEquals("upload", parts[1].jsonObject["source"]!!.jsonPrimitive.content)
		assertEquals("Plain text stays plain", encodedChatContent(" Plain text stays plain ", emptyList()))
	}

	@Test
	fun `encodes external phone context as explicitly untrusted shared content`() {
		val context =
			ChatPart.ExternalContext(
				"android_assist",
				"Firefox",
				"org.mozilla.firefox",
				"https://example.test",
				"Visible page text",
				1234,
			)

		val encoded = Json.parseToJsonElement(encodedChatContent("Summarize this", emptyList(), listOf(context))).jsonObject
		val parts = encoded["parts"]!!.jsonArray

		assertEquals(3, encoded["version"]!!.jsonPrimitive.content.toInt())
		assertEquals("Summarize this", parts[0].jsonObject["text"]!!.jsonPrimitive.content)
		assertEquals("android_assist", parts[1].jsonObject["source"]!!.jsonPrimitive.content)
		assertTrue(parts[1].jsonObject["untrusted"]!!.jsonPrimitive.content.toBoolean())
	}

	@Test
	fun `accepts only complete image metadata from an upload result`() {
		val image =
			imageFromUpload(
				Json.parseToJsonElement(
					"""{"id":"asset-2","filename":"photo.webp","mimeType":"image/webp","width":640,"height":480,"sizeBytes":1234}""",
				).jsonObject,
			)

		assertEquals("asset-2", image?.assetId)
		assertEquals(640, image?.width)
		assertNull(imageFromUpload(Json.parseToJsonElement("""{"id":"asset-3","filename":"notes.txt","mimeType":"text/plain"}""").jsonObject))
	}

	@Test
	fun `offline chat send uses the durable outbox and wakes sync`() {
		var payload: kotlinx.serialization.json.JsonObject? = null
		var key = ""
		var woke = false

		val queued =
			queueChatMessage(
				content = "offline note",
				sessionId = "session-1",
				temperature = 0.65,
				skillId = "imagegen",
				idemKey = "chat-test-key",
				sendLive = null,
				enqueueOffline = { value, idemKey -> payload = value; key = idemKey; true },
				wake = { woke = true },
			)

		assertTrue(queued)
		assertTrue(woke)
		assertEquals("chat-test-key", key)
		assertEquals("offline note", payload?.get("content")?.jsonPrimitive?.content)
		assertEquals("session-1", payload?.get("sessionId")?.jsonPrimitive?.content)
		assertEquals(0.65, payload?.get("temperature")?.jsonPrimitive?.content?.toDouble())
		assertEquals("imagegen", payload?.get("skillId")?.jsonPrimitive?.content)
	}

	@Test
	fun `live chat send preserves the delivery key`() {
		var receivedKey = ""
		val queued =
			queueChatMessage(
				content = "live note",
				sessionId = "session-1",
				temperature = 0.7,
				skillId = null,
				idemKey = "chat-live-key",
				sendLive = { _, _, _, _, key -> receivedKey = key; true },
				enqueueOffline = { _, _ -> error("live send must not use the offline path") },
				wake = { error("live send must not wake a missing service") },
			)

		assertTrue(queued)
		assertEquals("chat-live-key", receivedKey)
	}

	@Test
	fun `optimistic message exists before a synchronous acknowledgement`() {
		val pending = mutableListOf<ChatMsg>()
		val message =
			ChatMsg(
				id = "pending",
				role = "user",
				content = "question",
				createdAt = 1,
				idemKey = "chat-race",
			)

		val queued =
			stagePendingChatMessage(pending, message) {
				acknowledgePendingChatMessage(pending, "chat-race", 41)
				true
			}

		assertTrue(queued)
		assertEquals(41, pending.single().orderId)
	}

	@Test
	fun `failed dispatch removes the optimistic message`() {
		val pending = mutableListOf<ChatMsg>()
		val message = ChatMsg("pending", "user", "question", 1, idemKey = "chat-failed")

		assertEquals(false, stagePendingChatMessage(pending, message) { false })
		assertTrue(pending.isEmpty())
	}

	@Test
	fun `chat temperature is bounded and defaults safely`() {
		assertEquals(0.7, normalizeChatTemperature(null))
		assertEquals(0.7, normalizeChatTemperature(Double.NaN))
		assertEquals(0.7, normalizeChatTemperature(-0.01))
		assertEquals(0.7, normalizeChatTemperature(2.01))
		assertEquals(0.0, normalizeChatTemperature(0.0))
		assertEquals(2.0, normalizeChatTemperature(2.0))
	}

	@Test
	fun `context usage parser accepts only context events with non-negative totals`() {
		assertEquals(1_234, parseContextUsage(Json.parseToJsonElement("""{"type":"context","usage":{"totalTokens":1234}}""").jsonObject))
		assertNull(parseContextUsage(Json.parseToJsonElement("""{"type":"text","text":"1234"}""").jsonObject))
		assertNull(parseContextUsage(Json.parseToJsonElement("""{"type":"context","usage":{"totalTokens":-1}}""").jsonObject))
	}

	@Test
	fun `history replacement preserves the original structured wire content`() {
		val structured = """{"version":1,"parts":[{"type":"text","text":"Question"},{"type":"image","assetId":"asset-1"}]}"""
		val payload = replacementPayload(
			"session-1",
			listOf(ChatMsg("11", "user", "Question", 1, rawContent = structured)),
		)
		val message = payload["messages"]!!.jsonArray.single().jsonObject

		assertEquals("session-1", payload["sessionId"]!!.jsonPrimitive.content)
		assertEquals(listOf("11"), payload[clara.app.system.sync.LOCAL_SESSION_RETAINED_IDS]!!.jsonArray.map { it.jsonPrimitive.content })
		assertEquals("user", message["role"]!!.jsonPrimitive.content)
		assertEquals(structured, message["content"]!!.jsonPrimitive.content)
	}

	@Test
	fun `history override lasts until removed rows disappear and rolls back on failure`() {
		assertTrue(keepHistoryOverride(setOf("10", "11", "12"), setOf("11", "12"), failed = false))
		assertEquals(false, keepHistoryOverride(setOf("20"), setOf("11", "12"), failed = false))
		assertEquals(false, keepHistoryOverride(setOf("10", "11", "12"), setOf("11", "12"), failed = true))
	}

	@Test
	fun `image drafts survive serialization and ignore corrupt state`() {
		val original = listOf(ChatPart.Image("asset-4", "map.png", "image/png", "Map", 800, 600, 9_000))

		assertEquals(original, decodeImageDraft(encodeImageDraft(original)))
		assertEquals(emptyList(), decodeImageDraft("not json"))
		assertEquals(emptyList(), decodeImageDraft(null))
	}
}
