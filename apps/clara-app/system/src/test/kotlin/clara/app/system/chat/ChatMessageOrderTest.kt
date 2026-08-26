package clara.app.system.chat

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ChatMessageOrderTest {
	@Test
	fun `message ids break timestamp ties chronologically`() {
		val messages =
			listOf(
				ChatMsg("12", "assistant", "second", 1_000),
				ChatMsg("11", "user", "first", 1_000),
				ChatMsg("13", "user", "third", 1_001),
			)

		assertEquals(listOf("11", "12", "13"), messages.sortedWith(CHAT_MESSAGE_ORDER).map(ChatMsg::id))
	}
}
