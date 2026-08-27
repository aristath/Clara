package clara.app.ui.assistant

import clara.app.system.chat.ChatPart
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class AssistantSessionDraftStoreTest {
	@Test
	fun `round trips an unfinished assistant prompt and its untrusted context`() {
		val draft =
			AssistantSessionDraft(
				query = "What am I looking at?",
				context =
					ChatPart.ExternalContext(
						source = "android_assist",
						label = "Browser",
						packageName = "org.example.browser",
						uri = "https://example.test",
						text = "Visible screen text",
						capturedAt = 123,
					),
			)

		assertEquals(draft, decodeAssistantSessionDraft(encodeAssistantSessionDraft(draft, savedAt = 1_000), now = 2_000))
	}

	@Test
	fun `round trips an active assistant conversation for process death recovery`() {
		val draft =
			AssistantSessionDraft(
				query = "One more thing",
				conversationStarted = true,
				sessionId = "assistant-session-42",
			)

		assertEquals(draft, decodeAssistantSessionDraft(encodeAssistantSessionDraft(draft, savedAt = 1_000), now = 2_000))
	}

	@Test
	fun `loads version one unfinished drafts without inventing conversation state`() {
		assertEquals(
			AssistantSessionDraft(query = "legacy"),
			decodeAssistantSessionDraft("""{"version":1,"savedAt":1000,"query":"legacy"}""", now = 2_000),
		)
	}

	@Test
	fun `rejects unknown corrupt and unbounded drafts`() {
		assertNull(decodeAssistantSessionDraft(null))
		assertNull(decodeAssistantSessionDraft("not-json"))
		assertNull(decodeAssistantSessionDraft("""{"version":3,"savedAt":1000,"query":"hello"}""", now = 2_000))
		assertNull(
			decodeAssistantSessionDraft(
				"""{"version":2,"savedAt":1000,"query":"","conversationStarted":false,"sessionId":"unexpected"}""",
				now = 2_000,
			),
		)
		assertNull(
			decodeAssistantSessionDraft(
				encodeAssistantSessionDraft(
					AssistantSessionDraft(conversationStarted = true, sessionId = "s".repeat(257)),
					savedAt = 1_000,
				),
				now = 2_000,
			),
		)
		assertNull(decodeAssistantSessionDraft("""{"version":1,"savedAt":1000,"query":"${"x".repeat(64_001)}"}""", now = 2_000))
		assertNull(decodeAssistantSessionDraft(encodeAssistantSessionDraft(AssistantSessionDraft("stale"), 1_000), now = 3_602_000))
	}
}
