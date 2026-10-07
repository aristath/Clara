package clara.app.system.chat

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ChatSessionTest {
	@Test
	fun archivedStateIsParsedWithoutDroppingSession() {
		assertFalse(parseChatSession("""{"id":"live","name":"Live","updated_at":2,"archived_at":null}""")!!.archived)
		assertTrue(parseChatSession("""{"id":"old","name":"Old","updated_at":1,"archived_at":123}""")!!.archived)
		assertNull(parseChatSession("not-json"))
	}

	@Test
	fun voiceStateIsParsedWithSafeDefaults() {
		val session = parseChatSession("""{"id":"voice","tts_enabled":true,"listening_mode":"always-on"}""")!!
		assertTrue(session.ttsEnabled)
		assertEquals("always-on", session.listeningMode)
		val legacy = parseChatSession("""{"id":"quiet","listening_mode":"invalid"}""")!!
		assertFalse(legacy.ttsEnabled)
		assertEquals("disabled", legacy.listeningMode)
	}
	@Test
	fun privacyStateIsParsed() {
		val session = parseChatSession("""{"id":"secret","name":"abc","updated_at":2,"private":true,"locked":true}""")!!
		assertTrue(session.isPrivate)
		assertTrue(session.locked)
	}
}
