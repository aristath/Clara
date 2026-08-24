package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class BasicSettingsDraftsTest {
	@Test
	fun draftsRoundTripWithoutRuntimeSecret() {
		val runtime = RuntimeSettingsDraft("http://router/v2", "", "qwen", "http://summary", "http://search", "1500", true, true, "4100")
		val user = UserSettingsDraft("65536", "user-1", true, "5", "0.35", "1600", "1800")
		val stored = storedBasicSettingsDrafts(BasicSettingsDrafts(runtime, user))
		val restored = parseStoredBasicSettingsDrafts(stored)

		assertEquals(runtime, restored?.runtime)
		assertEquals(user, restored?.user)
		assertFalse(stored.contains("llmApiKey"))
	}

	@Test
	fun malformedDraftIsIgnored() {
		assertNull(parseStoredBasicSettingsDrafts("not-json"))
	}
}
