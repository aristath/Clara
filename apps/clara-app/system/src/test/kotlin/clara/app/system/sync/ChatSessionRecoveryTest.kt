package clara.app.system.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ChatSessionRecoveryTest {
	@Test
	fun `missing chat session is retried once without leaking client metadata`() {
		val item =
			MirrorDb.OutboxItem(
				id = 7,
				op = "chat.send",
				payload = """{"content":"still send me","sessionId":"deleted-session","temperature":0.7,"$CHAT_LOCAL_CREATED_AT":100,"$CHAT_LOCAL_ORDER_AFTER_ID":9}""",
				idemKey = "chat-original",
				attempts = 0,
				lastError = null,
				status = "pending",
				retryable = true,
				nextAttemptAt = 0,
			)

		val recovery = missingChatSessionRecovery(item, "session_not_found", "chat-recovery")!!
		assertEquals("deleted-session", recovery.staleSessionId)
		assertEquals("chat-recovery", recovery.idemKey)
		assertFalse("sessionId" in recovery.payload)
		assertEquals("deleted-session", recovery.payload[CHAT_RECOVERY_SESSION]?.jsonPrimitive?.content)

		val wire = chatWirePayload(recovery.payload)
		assertEquals("still send me", wire["content"]?.jsonPrimitive?.content)
		assertFalse("sessionId" in wire)
		assertFalse(CHAT_RECOVERY_SESSION in wire)
		assertFalse(CHAT_LOCAL_CREATED_AT in wire)
		assertFalse(CHAT_LOCAL_ORDER_AFTER_ID in wire)

		val recoveredItem = item.copy(payload = recovery.payload.toString(), idemKey = recovery.idemKey)
		assertNull(missingChatSessionRecovery(recoveredItem, "session_not_found", "chat-second-recovery"))
	}

	@Test
	fun `other write failures are never rewritten as a new chat`() {
		val chat = item("chat.send", """{"content":"hello","sessionId":"live-session"}""")
		assertNull(missingChatSessionRecovery(chat, "run_in_progress", "replacement"))
		assertNull(missingChatSessionRecovery(item("todo.create", """{"sessionId":"deleted-session"}"""), "session_not_found", "replacement"))
		assertNull(missingChatSessionRecovery(item("chat.send", """{"content":"already new"}"""), "session_not_found", "replacement"))
		assertEquals("live-session", Json.parseToJsonElement(chat.payload).jsonObject["sessionId"]?.jsonPrimitive?.content)
	}

	@Test
	fun `steer wire payload excludes optimistic transcript metadata`() {
		val payload =
			Json.parseToJsonElement(
				"""{"sessionId":"live-session","content":"redirect","$CHAT_LOCAL_CREATED_AT":100,"$CHAT_LOCAL_ORDER_AFTER_ID":9,"$LOCAL_OUTBOX_DEPENDENCY":"replace-first"}""",
			).jsonObject
		val wire = chatWirePayload(payload)

		assertEquals("live-session", wire["sessionId"]?.jsonPrimitive?.content)
		assertEquals("redirect", wire["content"]?.jsonPrimitive?.content)
		assertFalse(CHAT_LOCAL_CREATED_AT in wire)
		assertFalse(CHAT_LOCAL_ORDER_AFTER_ID in wire)
		assertFalse(LOCAL_OUTBOX_DEPENDENCY in wire)
		assertTrue(shouldDeferOutboxWrite(payload) { it == "replace-first" })
		assertFalse(shouldDeferOutboxWrite(payload) { false })
	}

	private fun item(op: String, payload: String) =
		MirrorDb.OutboxItem(1, op, payload, "original", 0, null, "pending", true, 0)
}
