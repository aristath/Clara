package clara.app.system.chat

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DisplayContentTest {
	@Test
	fun `structured messages preserve text images and tool activity`() {
		val content =
			"""{"version":2,"parts":[{"type":"text","text":"Done"},{"type":"image","assetId":"asset-1","filename":"chart.png","mimeType":"image/png"},{"type":"tool_call","name":"calendar","args":{"day":"today"}},{"type":"tool_result","name":"calendar","result":"2 events"}]}"""

		val rendered = DisplayContent.render(content)

		assertEquals("Done", rendered.text)
		assertTrue(rendered.parts[0] is ChatPart.Image)
		assertEquals(2, rendered.parts.filterIsInstance<ChatPart.Tool>().size)
	}

	@Test
	fun `malformed envelopes remain visible`() {
		assertEquals("{not json", DisplayContent.render("{not json").text)
	}
}
