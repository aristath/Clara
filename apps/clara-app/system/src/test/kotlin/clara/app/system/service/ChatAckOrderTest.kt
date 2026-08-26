package clara.app.system.service

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ChatAckOrderTest {
	@Test
	fun `canonical ids are delivered before stream subscription`() {
		val order = mutableListOf<String>()
		val ack = ChatWriteAck("chat-1", "session-1", "run-1", 10, 11)

		deliverChatAckBeforeStream(ack, { order += "ack:${it.userMessageId}" }) { order += "stream" }

		assertEquals(listOf("ack:10", "stream"), order)
	}
}
