package clara.app.system.notifications

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ClaraNotificationsTest {
	@Test
	fun `parses valid unexpired rows in stable order`() {
		val rows =
			listOf(
				"""{"id":9,"kind":"proactive","title":" Clara ","body":" **Ready** ","destination":"CHAT","silent":true,"expires_at":5000}""",
				"""{"id":3,"kind":"chat","title":"Project","body":"Done","destination":"CHAT","entity_id":"s1","silent":false,"expires_at":5000}""",
				"""{"id":2,"kind":"chat","title":"Old","body":"Expired","destination":"CHAT","expires_at":99}""",
				"not-json",
			)

		val parsed = parseRemoteNotifications(rows, now = 100)

		assertEquals(listOf(3L, 9L), parsed.map(RemoteNotification::id))
		assertEquals("s1", parsed.first().entityId)
		assertEquals("Clara", parsed.last().title)
		assertTrue(parsed.last().silent)
	}

	@Test
	fun `suppresses alerts whenever the app is visible`() {
		val item = RemoteNotification(1, "chat", "Clara", "Hi", "CHAT", "s1", false, 1000)
		assertTrue(shouldSuppress(item, NotificationVisibility(true, "CHAT", "s1")))
		assertTrue(shouldSuppress(item, NotificationVisibility(true, "TODOS", null)))
		assertFalse(shouldSuppress(item, NotificationVisibility(false, "CHAT", "s1")))
	}

	@Test
	fun `turns markdown into compact notification prose`() {
		assertEquals(
			"Update Read the report and run tests.",
			plainNotificationText("### Update\n\nRead the [report](https://example.com) and run `tests`.*"),
		)
	}

	@Test
	fun `notification ids are deterministic positive and avoid foreground service id`() {
		assertEquals(stableNotificationId(123456789L), stableNotificationId(123456789L))
		assertTrue(stableNotificationId(0) >= 2)
	}

	@Test
	fun `batches every notification receipt into deterministic Core-sized writes`() {
		val ids = (450L downTo 1L).toList() + listOf(1L, 200L, 0L, -1L)

		val batches = notificationAckBatches(ids)

		assertEquals(listOf(200, 200, 50), batches.map { it.ids.size })
		assertEquals((1L..450L).toList(), batches.flatMap(NotificationAckBatch::ids))
		assertEquals(batches, notificationAckBatches(ids.shuffled()))
		assertEquals(3, batches.map(NotificationAckBatch::idemKey).distinct().size)
		assertTrue(batches.all { it.idemKey.length == 64 })
		assertTrue(batches.all { it.idemKey.matches(Regex("^notification-ack-batch-[0-9a-f]{41}$")) })
	}

	@Test
	fun `local problem ids are deterministic positive and avoid foreground service id`() {
		val first = stableLocalNotificationId("problem:clara-unavailable")
		assertEquals(first, stableLocalNotificationId("problem:clara-unavailable"))
		assertTrue(first >= 2)
	}
}
