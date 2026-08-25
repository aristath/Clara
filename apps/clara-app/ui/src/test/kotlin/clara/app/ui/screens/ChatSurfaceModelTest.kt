package clara.app.ui.screens

import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ChatSurfaceModelTest {
	@Test
	fun `session reactions retain only supported numeric entries`() {
		val payload = Json.parseToJsonElement(
			"""{"42":"thumbs_up","43":"heart","44":"unknown","bad":"thumbs_down"}""",
		)

		assertEquals(mapOf(42 to "thumbs_up", 43 to "heart"), parseSessionReactions(payload))
	}
}
