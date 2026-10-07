package clara.app.ui.screens

import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class VoiceComposerStatusTest {
	private fun status(extra: String = "") = Json.parseToJsonElement("""{"owned":true,"sessionId":"chat","clientId":"client","phase":"recording","mode":"wake","partial":"Open my calendar","wakeDetected":true$extra}""")
	@Test fun wakeAndLiveTranscriptAreScopedToTheForegroundComposer() {
		val state = parseVoiceComposerStatus(status(), "chat", "client")!!
		assertEquals("Wake word detected · Listening", state.label)
		assertEquals("Open my calendar", state.preview)
		assertNull(parseVoiceComposerStatus(status(), "other", "client"))
		assertNull(parseVoiceComposerStatus(status(), "chat", "other-client"))
		assertNull(parseVoiceComposerStatus(status(",\"owned\":false"), "chat", "client"))
	}
	@Test fun completedAndPausedTranscriptsAreNotShownButErrorsRetainThePreview() {
		val base = parseVoiceComposerStatus(status(), "chat", "client")!!
		assertEquals("", base.copy(phase = "listening").preview)
		assertEquals("", base.copy(phase = "paused").preview)
		assertEquals("Listening paused", base.copy(phase = "paused").label)
		assertEquals("Open my calendar", base.copy(phase = "error", error = "Disconnected").preview)
		assertEquals("Disconnected", base.copy(phase = "error", error = "Disconnected").label)
		assertEquals("Listening", base.copy(phase = "listening", mode = "always-on", wakeDetected = false).label)
	}
	@Test fun malformedStatusIsIgnored() {
		assertNull(parseVoiceComposerStatus(Json.parseToJsonElement("null"), "chat", "client"))
		assertNull(parseVoiceComposerStatus(status(",\"phase\":\"unexpected\""), "chat", "client"))
	}
}
