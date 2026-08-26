package clara.app.ui

import android.content.Context
import android.os.ParcelFileDescriptor
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.notifications.PhoneNotificationAccess
import clara.app.system.notifications.NotificationCaptureMode
import clara.app.system.notifications.PhoneNotificationSettings
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NotificationListenerLifecycleInstrumentedTest {
	private val target: Context = ApplicationProvider.getApplicationContext()
	private val instrumentation = InstrumentationRegistry.getInstrumentation()

	@Before
	fun prepare() {
		assumeTrue("Run after granting Clara notification-listener access", PhoneNotificationAccess(target).listenerGranted())
		assumeTrue("Install :release-smoke for the separate notification source", fixtureInstalled())
		shell("pm grant $FIXTURE_PACKAGE android.permission.POST_NOTIFICATIONS")
		target.deleteDatabase(MirrorDb.NAME)
		PhoneNotificationSettings(target).apply {
			setEnabled(true)
			setIncludeSensitive(false)
			setIncludeOngoing(false)
			setIncludeSystem(false)
			setAppMode(FIXTURE_PACKAGE, NotificationCaptureMode.INCLUDE)
		}
	}

	@After
	fun clean() {
		PhoneNotificationSettings(target).setEnabled(false)
		publish("cancel")
		target.deleteDatabase(MirrorDb.NAME)
	}

	@Test
	fun realAndroidCallbacksPersistPostedUpdatedAndRemovedInOrder() {
		publish("post", "first")
		val posted = waitForRows { rows -> rows.any { it.op == "phone.notification.upsert" && it.payloadObject()["text"]?.jsonPrimitive?.content == "first" } }
		val recordId = posted.firstNotNullOf { row -> row.payloadObject()["id"]?.jsonPrimitive?.content.takeIf { row.payloadObject()["text"]?.jsonPrimitive?.content == "first" } }
		publish("post", "second")
		waitForRows { rows -> rows.any { it.payloadObject()["id"]?.jsonPrimitive?.content == recordId && it.payloadObject()["text"]?.jsonPrimitive?.content == "second" } }
		publish("cancel")
		val rows = waitForRows { values -> values.any { it.op == "phone.notification.remove" && it.payloadObject()["id"]?.jsonPrimitive?.content == recordId } }
		val lifecycleRows = rows.filter { it.payloadObject()["id"]?.jsonPrimitive?.content == recordId }
		val payloads = lifecycleRows.map { it.payloadObject() }

		assertEquals("phone.notification.upsert", lifecycleRows.first().op)
		assertEquals("phone.notification.remove", lifecycleRows.last().op)
		assertEquals("posted", payloads.first()["lifecycle"]?.jsonPrimitive?.content)
		assertEquals("first", payloads[0]["text"]?.jsonPrimitive?.content)
		assertTrue(payloads.drop(1).dropLast(1).any { it["lifecycle"]?.jsonPrimitive?.content == "updated" && it["text"]?.jsonPrimitive?.content == "second" })
		assertTrue(payloads.all { it["id"]?.jsonPrimitive?.content == recordId })
		assertTrue(
			MirrorDb(target).use { db ->
				db.readableDatabase.rawQuery(
					"SELECT COUNT(*) FROM phone_notification_records WHERE record_id = ? AND active = 0",
					arrayOf(recordId),
				).use {
					it.moveToFirst() && it.getInt(0) == 1
				}
			},
		)
	}

	private fun waitForRows(predicate: (List<MirrorDb.OutboxItem>) -> Boolean): List<MirrorDb.OutboxItem> {
		val deadline = System.currentTimeMillis() + 10_000
		var lastRows = emptyList<MirrorDb.OutboxItem>()
		do {
			val rows = MirrorDb(target).use { it.pendingOutbox(limit = 20, now = Long.MAX_VALUE) }
			lastRows = rows
			if (predicate(rows)) return rows
			Thread.sleep(50)
		} while (System.currentTimeMillis() < deadline)
		error("Timed out waiting for notification lifecycle writes: ${lastRows.map { it.op to it.payload }}")
	}

	private fun MirrorDb.OutboxItem.payloadObject() = Json.parseToJsonElement(payload).jsonObject

	private fun shell(command: String): String =
		ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command))
			.bufferedReader()
			.use { it.readText() }

	private fun publish(
		op: String,
		text: String? = null,
	) {
		val textArg = text?.let { " --es text $it" }.orEmpty()
		val output = shell("am broadcast -n $FIXTURE_PACKAGE/clara.release.smoke.TestNotificationReceiver --es op $op$textArg")
		check(output.contains("Broadcast completed")) { output }
	}

	private fun fixtureInstalled(): Boolean =
		shell("pm path $FIXTURE_PACKAGE").contains("package:")

	companion object {
		private const val FIXTURE_PACKAGE = "clara.release.smoke"
	}
}
