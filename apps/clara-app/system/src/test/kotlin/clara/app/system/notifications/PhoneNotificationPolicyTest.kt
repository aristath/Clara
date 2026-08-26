package clara.app.system.notifications

import android.app.Notification
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PhoneNotificationPolicyTest {
	private val policy = PhoneNotificationPolicy("clara.app")
	private val ordinary =
		NotificationCaptureCandidate(
			packageName = "org.example.app",
			channelId = "updates",
			category = null,
			ongoing = false,
			groupSummary = false,
			systemSource = false,
		)

	@Test
	fun `capture is disabled until the user explicitly turns it on`() {
		val result = policy.decide(ordinary, NotificationCapturePreferences())
		assertFalse(result.capture)
		assertEquals(NotificationCaptureExclusion.DISABLED, result.exclusion)
	}

	@Test
	fun `Clara and duplicate group summaries never feed back into awareness`() {
		val enabled = NotificationCapturePreferences(enabled = true, includeSensitive = true, includeOngoing = true, includeSystem = true)
		assertEquals(
			NotificationCaptureExclusion.CLARA,
			policy.decide(ordinary.copy(packageName = "clara.app"), enabled, channelMode = NotificationCaptureMode.INCLUDE).exclusion,
		)
		assertEquals(
			NotificationCaptureExclusion.GROUP_SUMMARY,
			policy.decide(ordinary.copy(groupSummary = true), enabled, channelMode = NotificationCaptureMode.INCLUDE).exclusion,
		)
	}

	@Test
	fun `sensitive ongoing and system notifications remain excluded by default`() {
		val enabled = NotificationCapturePreferences(enabled = true)
		assertEquals(
			NotificationCaptureExclusion.SENSITIVE,
			policy.decide(ordinary.copy(category = Notification.CATEGORY_MESSAGE), enabled).exclusion,
		)
		assertEquals(NotificationCaptureExclusion.ONGOING, policy.decide(ordinary.copy(ongoing = true), enabled).exclusion)
		assertEquals(NotificationCaptureExclusion.SYSTEM, policy.decide(ordinary.copy(systemSource = true), enabled).exclusion)
	}

	@Test
	fun `channel rules override app rules and explicit inclusion is consent for restricted sources`() {
		val enabled = NotificationCapturePreferences(enabled = true)
		val restricted = ordinary.copy(category = Notification.CATEGORY_MESSAGE, ongoing = true, systemSource = true)
		assertTrue(
			policy
				.decide(
					restricted,
					enabled,
					appMode = NotificationCaptureMode.EXCLUDE,
					channelMode = NotificationCaptureMode.INCLUDE,
				)
				.capture,
		)
		assertEquals(
			NotificationCaptureExclusion.SOURCE_RULE,
			policy
				.decide(
					ordinary,
					enabled,
					appMode = NotificationCaptureMode.INCLUDE,
					channelMode = NotificationCaptureMode.EXCLUDE,
				)
				.exclusion,
		)
	}
}

class PhoneNotificationIdentityTest {
	@Test
	fun `record ids are stable per Android notification instance and valid UUIDs`() {
		val first = stableNotificationRecordId("0|org.example|42|null|10001", 10_000)
		assertEquals(first, stableNotificationRecordId("0|org.example|42|null|10001", 10_000))
		assertFalse(first == stableNotificationRecordId("0|org.example|42|null|10001", 10_001))
		assertEquals(first, java.util.UUID.fromString(first).toString())
	}

	@Test
	fun `removal reasons stay meaningful without depending on hidden platform APIs`() {
		assertEquals("click", ClaraNotificationListenerService.removalReasonName(1))
		assertEquals("snoozed", ClaraNotificationListenerService.removalReasonName(18))
		assertEquals("unknown", ClaraNotificationListenerService.removalReasonName(999))
	}
}
