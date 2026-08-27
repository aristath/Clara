package clara.app.ui.files

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class VerifiedFileActionsTest {
	@Test
	fun `strips optional MIME parameters for Android intent matching`() {
		assertEquals("text/plain", androidIntentMimeType("text/plain; charset=utf-8"))
		assertEquals("image/png", androidIntentMimeType(" image/png "))
		assertEquals("application/octet-stream", androidIntentMimeType(" ; charset=utf-8"))
	}
}
