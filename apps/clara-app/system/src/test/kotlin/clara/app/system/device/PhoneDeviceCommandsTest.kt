package clara.app.system.device

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PhoneDeviceCommandsTest {
	@Test
	fun `parses and orders the complete supported command payloads`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_prepare","phone_number":"+30 690 000 0000","requested_by":"user:user-1:assistant","confirmation_policy":"always","created_at":20,"expires_at":200}""",
					"""{"id":"38a6bfa7-bd6c-4d44-9e96-94151e9b2e72","kind":"message_compose","recipient":"+30 690 000 0000","body":"Dinner at eight?","created_at":10,"expires_at":100}""",
				),
			)

		assertEquals(listOf("message_compose", "call_prepare"), commands.map(PhoneDeviceCommand::kind))
		assertEquals("Dinner at eight?", commands.first().body)
		assertEquals("+30 690 000 0000", commands.last().phoneNumber)
		assertEquals("clara", commands.first().requestedBy)
		assertEquals("user:user-1:assistant", commands.last().requestedBy)
		assertTrue(commands.all { it.confirmationPolicy == "always" })
	}

	@Test
	fun `drops malformed ids kinds schemes and oversized data`() {
		val rows =
			listOf(
				"""{"id":"not-a-uuid","kind":"call_prepare","phone_number":"123","expires_at":100}""",
				"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"unknown","phone_number":"123","expires_at":100}""",
				"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_prepare","phone_number":"tel:+306900000000","expires_at":100}""",
				"""{"id":"38a6bfa7-bd6c-4d44-9e96-94151e9b2e72","kind":"message_compose","recipient":"https://evil.test","body":"hello","expires_at":100}""",
				"""{"id":"40358011-c901-4a42-bdca-b9173f868415","kind":"message_compose","expires_at":100}""",
				"""{"id":"358d809c-05e0-4e72-9ec8-479dcc90de5d","kind":"message_compose","body":"${"x".repeat(4_001)}","expires_at":100}""",
				"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_prepare","phone_number":"123","confirmation_policy":"silent","expires_at":100}""",
				"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"call_prepare","phone_number":"123","requested_by":42,"expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}
}
