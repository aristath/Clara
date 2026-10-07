package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class BasicSettingsDraftsTest {
	@Test
	fun draftsRoundTripWithoutRuntimeSecret() {
		val runtime = RuntimeSettingsDraft("http://router/v2", "", "qwen", "http://summary", "http://search", "1500", true, true, "4100")
			.copy(audioInputDevice = "jabra-microphone", audioOutputDevice = "jabra-stable", audioAutoPlay = false, wakeEnabled = true, wakePhrase = "Clara", wakeSessionId = "11111111-2222-3333-4444-555555555555", wakeThreshold = "0.25")
		val user = UserSettingsDraft("65536", "user-1", true, "5", "0.35", "1600", "1800")
			.copy(contextCompactionModel = "summary-model")
		val automation = AutomationDraft(true, "3600000", "600000", false, "900000", "120000", true, "check", "I will save")
		val permissions =
			ToolPermissionsDraft(
				defaults = mapOf("chat" to "deny", "autonomy" to "allow"),
				overrides = mapOf("chat" to mapOf("shell" to "allow"), "autonomy" to emptyMap()),
			)
		val stored = storedBasicSettingsDrafts(BasicSettingsDrafts(runtime, user, automation, permissions))
		val restored = parseStoredBasicSettingsDrafts(stored)

		assertEquals(runtime, restored?.runtime)
		assertEquals(user, restored?.user)
		assertEquals(automation, restored?.automation)
		assertEquals(permissions, restored?.toolPermissions)
		assertFalse(stored.contains("llmApiKey"))
	}

	@Test
	fun malformedDraftIsIgnored() {
		assertNull(parseStoredBasicSettingsDrafts("not-json"))
	}
}
