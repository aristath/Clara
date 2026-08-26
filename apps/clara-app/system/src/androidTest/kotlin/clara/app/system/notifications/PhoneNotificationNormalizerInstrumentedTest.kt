package clara.app.system.notifications

import android.app.Notification
import android.app.Person
import android.content.Context
import android.os.UserHandle
import android.service.notification.StatusBarNotification
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PhoneNotificationNormalizerInstrumentedTest {
	private val context: Context = ApplicationProvider.getApplicationContext()

	@After
	fun cleanSettings() {
		context.getSharedPreferences("phone_notification_awareness", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@Test
	fun capturesBoundedVisibleContentProgressPeopleMessagesAndReplyMetadata() {
		val alex = Person.Builder().setName("Alex").setUri("tel:+301234").build()
		val reply = android.app.RemoteInput.Builder("reply").setLabel("Reply").build()
		val action =
			Notification.Action.Builder(null, "Reply", null)
				.addRemoteInput(reply)
				.setSemanticAction(Notification.Action.SEMANTIC_ACTION_REPLY)
				.build()
		val notification =
			Notification.Builder(context, "messages")
				.setContentTitle("Dinner")
				.setContentText("At seven?")
				.setCategory(Notification.CATEGORY_MESSAGE)
				.setProgress(10, 4, false)
				.setStyle(
					Notification.MessagingStyle(alex)
						.setConversationTitle("Plans")
						.addMessage("At seven?", 1_000, alex),
				)
				.addAction(action)
				.build()
		notification.extras.putParcelableArrayList(Notification.EXTRA_PEOPLE_LIST, arrayListOf(alex))
		val normalized = PhoneNotificationNormalizer.normalize(context, status(notification, 1_000), null, "posted", 1_100)
		val payload = normalized.payload

		assertEquals(Notification.CATEGORY_MESSAGE, payload["category"]?.jsonPrimitive?.content)
		assertTrue(payload["title"]?.jsonPrimitive?.content.orEmpty().contains("Plans"))
		assertEquals("Plans", payload["conversationTitle"]?.jsonPrimitive?.content)
		assertEquals("Alex", payload["people"]?.jsonArray?.single()?.jsonObject?.get("name")?.jsonPrimitive?.content)
		assertEquals("At seven?", payload["messages"]?.jsonArray?.single()?.jsonObject?.get("text")?.jsonPrimitive?.content)
		assertEquals(4, payload["progress"]?.jsonObject?.get("value")?.jsonPrimitive?.content?.toInt())
		assertTrue(payload["actions"]?.jsonArray?.single()?.jsonObject?.get("remoteInput")?.jsonPrimitive?.content?.toBoolean() == true)
	}

	@Test
	fun preservesSecretAndPrivatePublicVersionRedaction() {
		val public = Notification.Builder(context, "private").setContentTitle("New message").build()
		val private =
			Notification.Builder(context, "private")
				.setContentTitle("Private sender")
				.setContentText("Private body")
				.setVisibility(Notification.VISIBILITY_PRIVATE)
				.setPublicVersion(public)
				.build()
		val privatePayload = PhoneNotificationNormalizer.normalize(context, status(private, 2_000), null, "posted").payload
		assertEquals("publicVersion", privatePayload["redaction"]?.jsonPrimitive?.content)
		assertEquals("New message", privatePayload["title"]?.jsonPrimitive?.content)
		assertNotEquals("Private body", privatePayload["text"]?.jsonPrimitive?.content)

		val secret =
			Notification.Builder(context, "secret")
				.setContentTitle("Secret sender")
				.setContentText("Secret body")
				.setVisibility(Notification.VISIBILITY_SECRET)
				.build()
		val secretPayload = PhoneNotificationNormalizer.normalize(context, status(secret, 3_000), null, "posted").payload
		assertEquals("secret", secretPayload["redaction"]?.jsonPrimitive?.content)
		assertTrue(secretPayload["title"].toString() == "null")
		assertFalse(secretPayload.toString().contains("Secret body"))
	}

	@Test
	fun sourceRulesPersistIndependentlyForAppsAndChannels() {
		val settings = PhoneNotificationSettings(context)
		settings.setEnabled(true)
		settings.setIncludeSensitive(true)
		settings.setRetentionDays(90)
		settings.markSynced(12_345)
		settings.setAppMode("org.example.chat", NotificationCaptureMode.EXCLUDE)
		settings.setChannelMode("org.example.chat", "mentions", NotificationCaptureMode.INCLUDE)

		val reopened = PhoneNotificationSettings(context)
		assertTrue(reopened.preferences().enabled)
		assertTrue(reopened.preferences().includeSensitive)
		assertEquals(90, reopened.preferences().retentionDays)
		assertEquals(12_345L, reopened.lastSyncedAt())
		assertEquals(NotificationCaptureMode.EXCLUDE, reopened.appMode("org.example.chat"))
		assertEquals(NotificationCaptureMode.INCLUDE, reopened.channelMode("org.example.chat", "mentions"))
		assertEquals(NotificationCaptureMode.DEFAULT, reopened.channelMode("org.example.chat", "messages"))
	}

	@Test
	fun retentionIsBoundedAndDefaultsToThirtyDays() {
		val settings = PhoneNotificationSettings(context)
		assertEquals(30, settings.preferences().retentionDays)
		settings.setRetentionDays(0)
		assertEquals(1, settings.preferences().retentionDays)
		settings.setRetentionDays(4_000)
		assertEquals(3_650, settings.preferences().retentionDays)
	}

	private fun status(
		notification: Notification,
		postTime: Long,
	): StatusBarNotification =
		StatusBarNotification(
			"org.example.chat",
			"org.example.chat",
			42,
			"tag",
			10_001,
			123,
			0,
			notification,
			UserHandle.getUserHandleForUid(10_001),
			postTime,
		)
}
