package clara.app.ui.assistant

import android.speech.SpeechRecognizer
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class AssistantSpeechControllerTest {
	@Test
	fun `partial recognition appends to existing typed text without duplicating whitespace`() {
		assertEquals("Ask about this screen", recognizedText(" Ask about ", listOf(" this screen ")))
		assertEquals("this screen", recognizedText("", listOf("this screen")))
		assertNull(recognizedText("existing", listOf("   ")))
		assertNull(recognizedText("existing", emptyList()))
	}

	@Test
	fun `speech failures retain a useful text fallback`() {
		assertEquals(
			"Microphone access is off. Enable it in Settings → Phone.",
			speechErrorMessage(SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS),
		)
		assertEquals(
			"I didn’t catch that. Tap the microphone to try again.",
			speechErrorMessage(SpeechRecognizer.ERROR_NO_MATCH),
		)
		assertEquals(
			"Voice input stopped. Tap the microphone to try again or use text.",
			speechErrorMessage(SpeechRecognizer.ERROR_AUDIO),
		)
	}
}
