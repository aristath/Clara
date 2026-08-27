package clara.app.system.device

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PhoneDeviceCommandsTest {
	@Test
	fun `current location obeys Android foreground and notification boundaries`() {
		assertEquals(
			PhoneLocationCommandRoute.FOREGROUND,
			phoneLocationCommandRoute(backgroundLocationGranted = false, appVisible = true, canNotify = true),
		)
		assertEquals(
			PhoneLocationCommandRoute.BACKGROUND,
			phoneLocationCommandRoute(backgroundLocationGranted = true, appVisible = false, canNotify = true),
		)
		assertEquals(
			PhoneLocationCommandRoute.NOTIFY,
			phoneLocationCommandRoute(backgroundLocationGranted = false, appVisible = false, canNotify = true),
		)
		assertEquals(
			PhoneLocationCommandRoute.WAIT_FOR_APP,
			phoneLocationCommandRoute(backgroundLocationGranted = false, appVisible = false, canNotify = false),
		)
	}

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
	fun `parses complete bounded contact drafts without provider references`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"82bd357a-4db0-4269-b30f-ab455cba32c1","kind":"contact_create","display_name":"Ada Lovelace","phones":[{"value":"+44 20 1234","label":"mobile"}],"emails":[{"value":"ada@example.com","label":"work"}],"organization":"Analytical Engines","job_title":"Programmer","notes":"Introduced by Charles","birthday":"--12-10","relationships":[{"name":"Charles Babbage","label":"colleague"}],"created_at":30,"expires_at":300}""",
					"""{"id":"0edb6db4-b2ba-4be5-85ec-e35167147210","kind":"contact_edit","contact_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","emails":[{"value":"ada@lovelace.example"}],"created_at":40,"expires_at":400}""",
				),
			)

		assertEquals(listOf("contact_create", "contact_edit"), commands.map(PhoneDeviceCommand::kind))
		assertEquals("Ada Lovelace", commands.first().contactDraft?.displayName)
		assertEquals("+44 20 1234", commands.first().contactDraft?.phones?.single()?.value)
		assertEquals("--12-10", commands.first().contactDraft?.birthday)
		assertEquals("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", commands.last().contactId)
		assertEquals("ada@lovelace.example", commands.last().contactDraft?.emails?.single()?.value)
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
				"""{"id":"82bd357a-4db0-4269-b30f-ab455cba32c1","kind":"contact_create","expires_at":100}""",
				"""{"id":"82bd357a-4db0-4269-b30f-ab455cba32c1","kind":"contact_create","emails":[{"value":"not an email"}],"expires_at":100}""",
				"""{"id":"82bd357a-4db0-4269-b30f-ab455cba32c1","kind":"contact_create","birthday":"2025-02-29","expires_at":100}""",
				"""{"id":"0edb6db4-b2ba-4be5-85ec-e35167147210","kind":"contact_edit","contact_id":"content://contacts/1","display_name":"Ada","expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}

	@Test
	fun `parses bounded preauthorized location and confirmed navigation commands`() {
		val commands =
			parsePhoneDeviceCommands(
				listOf(
					"""{"id":"41a43152-d07a-4e1b-b30f-4e378535a12e","kind":"location_current","precision":"precise","confirmation_policy":"preauthorized","created_at":10,"expires_at":100}""",
					"""{"id":"38a6bfa7-bd6c-4d44-9e96-94151e9b2e72","kind":"navigation_prepare","latitude":37.9838,"longitude":23.7275,"label":"Athens centre","mode":"navigate","confirmation_policy":"always","created_at":20,"expires_at":200}""",
				),
			)

		assertEquals(listOf("location_current", "navigation_prepare"), commands.map(PhoneDeviceCommand::kind))
		assertEquals(clara.app.system.context.PhoneLocationPrecision.PRECISE, commands.first().locationPrecision)
		assertEquals("preauthorized", commands.first().confirmationPolicy)
		assertEquals(37.9838, commands.last().navigationLatitude)
		assertEquals(23.7275, commands.last().navigationLongitude)
		assertEquals("Athens centre", commands.last().navigationLabel)
		assertEquals("navigate", commands.last().navigationMode)
	}

	@Test
	fun `rejects location escalation and unsafe or incomplete navigation payloads`() {
		val rows =
			listOf(
				"""{"id":"00000000-0000-4000-8000-000000000001","kind":"location_current","precision":"precise","confirmation_policy":"always","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000002","kind":"location_current","precision":"street","confirmation_policy":"preauthorized","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000003","kind":"navigation_prepare","query":"https://evil.test","mode":"navigate","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000004","kind":"navigation_prepare","query":"geo:37.9,23.7","mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000005","kind":"navigation_prepare","query":"Athens\nintent://evil","mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000006","kind":"navigation_prepare","latitude":91,"longitude":23.7,"mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000007","kind":"navigation_prepare","latitude":37.9,"mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000008","kind":"navigation_prepare","query":"Athens","mode":"launch","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000009","kind":"navigation_prepare","mode":"show","expires_at":100}""",
				"""{"id":"00000000-0000-4000-8000-000000000010","kind":"navigation_prepare","query":"${"x".repeat(501)}","mode":"show","expires_at":100}""",
			)

		assertTrue(parsePhoneDeviceCommands(rows).isEmpty())
	}
}
