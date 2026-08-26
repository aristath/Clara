package clara.app.system.notifications

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class PhoneNotificationCommandsTest {
	@Test
	fun `parses bounded commands in stable creation order`() {
		val rows =
			listOf(
				"""{"id":"second","notification_id":"record-2","action":"invoke","action_id":"0","input_text":"Yes","snooze_ms":null,"app_name":"Chat","package_name":"org.example.chat","title":"Alex","action_title":"Reply","requested_by":"user:user-1:assistant","confirmation_policy":"always","created_at":20,"expires_at":200}""",
				"""{"id":"first","notification_id":"record-1","action":"dismiss","action_id":null,"input_text":null,"snooze_ms":null,"app_name":"Mail","package_name":"org.example.mail","title":"Receipt","action_title":null,"created_at":10,"expires_at":100}""",
				"""{"id":"bad","notification_id":"record-3","action":"delete","created_at":1,"expires_at":100}""",
				"not-json",
			)

		val commands = parsePhoneNotificationCommands(rows)

		assertEquals(listOf("first", "second"), commands.map(PhoneNotificationCommand::id))
		assertEquals("dismiss", commands.first().action)
		assertNull(commands.first().inputText)
		assertEquals("Yes", commands.last().inputText)
		assertEquals("clara", commands.first().requestedBy)
		assertEquals("user:user-1:assistant", commands.last().requestedBy)
		assertEquals("always", commands.last().confirmationPolicy)
	}

	@Test
	fun `does not coerce non-string ids or action arguments`() {
		val rows =
			listOf(
				"""{"id":42,"notification_id":"record","action":"open","created_at":1,"expires_at":100}""",
				"""{"id":"command","notification_id":"record","action":"invoke","action_id":0,"created_at":1,"expires_at":100}""",
			)

		val commands = parsePhoneNotificationCommands(rows)

		assertEquals(1, commands.size)
		assertEquals("command", commands.single().id)
		assertNull(commands.single().actionId)
	}

	@Test
	fun `rejects commands that request anything other than explicit local confirmation`() {
		val commands =
			parsePhoneNotificationCommands(
				listOf(
					"""{"id":"silent","notification_id":"record","action":"open","confirmation_policy":"silent","created_at":1,"expires_at":100}""",
					"""{"id":"bad-requester","notification_id":"record","action":"open","requested_by":42,"created_at":1,"expires_at":100}""",
				),
			)

		assertEquals(emptyList(), commands)
	}

	@Test
	fun `reports why local confirmation cannot be delivered`() {
		assertEquals(
			"Notification awareness is off, so confirmation could not be shown.",
			phoneNotificationConfirmationUnavailableMessage(awarenessEnabled = false, notificationsAvailable = true),
		)
		assertEquals(
			"Clara notifications are disabled, so confirmation could not be shown.",
			phoneNotificationConfirmationUnavailableMessage(awarenessEnabled = true, notificationsAvailable = false),
		)
		assertNull(phoneNotificationConfirmationUnavailableMessage(awarenessEnabled = true, notificationsAvailable = true))
	}
}
