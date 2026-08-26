package clara.app.system.chat

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ChatMessageOrderTest {
	@Test
	fun `append-only message ids own chronology when timestamps go backwards`() {
		val messages =
			listOf(
				ChatMsg("12", "assistant", "second", 1_000),
				ChatMsg("11", "user", "first", 2_000),
				ChatMsg("13", "user", "third", 1_001),
			)

		assertEquals(listOf("11", "12", "13"), messages.sortedWith(CHAT_MESSAGE_ORDER).map(ChatMsg::id))
	}
}
