package clara.app.ui

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Base64
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.notifications.NotificationCaptureMode
import clara.app.system.notifications.PhoneNotificationSettings
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Real Android notification-listener and production pipe acceptance. */
class LiveNotificationInstrumentedTest {
	private val context: Context
		get() = ApplicationProvider.getApplicationContext()
	private val instrumentation
		get() = InstrumentationRegistry.getInstrumentation()

	@Test
	fun capturesUpdatesRepliesAndRemovalThroughCore() {
		val arguments = InstrumentationRegistry.getArguments()
		val encoded = arguments.getString(ARG_PAIRING_PAYLOAD)
		assumeTrue(
			"Run through scripts/test-live-notifications.sh",
			arguments.getString(ARG_LIVE_NOTIFICATIONS) == "true" && !encoded.isNullOrBlank(),
		)
		val payload = String(Base64.decode(requireNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8)
		instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
		PhoneNotificationSettings(context).apply {
			clear()
			assertTrue(setEnabled(true))
			assertTrue(setIncludeSensitive(false))
			assertTrue(setIncludeOngoing(false))
			assertTrue(setIncludeSystem(false))
			assertTrue(setAppMode(FIXTURE_PACKAGE, NotificationCaptureMode.INCLUDE))
		}
		shell("am broadcast -n $FIXTURE_RECEIVER --es op notification_reset")

		val intent = Intent(Intent.ACTION_VIEW, Uri.parse(payload), context, MainActivity::class.java)
		try {
			ActivityScenario.launch<MainActivity>(intent).use {
				waitUntil(CONNECTION_TIMEOUT_MS) {
					val state = DataSyncService.connectionState.value
					state.connected && state.route == "CLOUDFLARE"
				}
				shell("am broadcast -n $FIXTURE_RECEIVER --es op post --es slot live --es text live-notification-first")
				waitUntil(CALLBACK_TIMEOUT_MS) { fixtureRecordCount(active = true) == 1 }
				val firstUpdatedAt = fixtureUpdatedAt()
				shell("am broadcast -n $FIXTURE_RECEIVER --es op post --es slot live --es text live-notification-updated")
				waitUntil(CALLBACK_TIMEOUT_MS) { fixtureUpdatedAt() > firstUpdatedAt }

				val commandId = awaitCommandId()
				val manager = context.getSystemService(NotificationManager::class.java)
				var confirmation: android.service.notification.StatusBarNotification? = null
				waitUntil(COMMAND_TIMEOUT_MS) {
					confirmation = manager.activeNotifications.firstOrNull { it.tag == "clara:phone-command:$commandId" }
					confirmation != null
				}
				val posted = checkNotNull(confirmation)
				assertEquals("Clara wants to reply", posted.notification.extras.getString("android.title"))
				assertEquals("Clara release smoke · Lifecycle", posted.notification.extras.getString("android.text"))
				assertEquals(2, posted.notification.actions.size)
				posted.notification.actions.last().actionIntent.send()

				waitUntil(CALLBACK_TIMEOUT_MS) {
					shell("am broadcast -n $FIXTURE_RECEIVER --es op notification_status").contains("result=invoked:Approved by Clara")
				}
				waitUntil(CALLBACK_TIMEOUT_MS) {
					MirrorDb(context).use { db -> db.phoneNotificationCommandDeliveries()[commandId]?.status == "reported" }
				}
				shell("am broadcast -n $FIXTURE_RECEIVER --es op cancel")
				waitUntil(CALLBACK_TIMEOUT_MS) { fixtureRecordCount(active = true) == 0 }
				awaitOutboxDrained()
				assertFalse(manager.activeNotifications.any { it.tag == "clara:phone-command:$commandId" })
			}
		} finally {
			PhoneNotificationSettings(context).clear()
			shell("am broadcast -n $FIXTURE_RECEIVER --es op notification_reset")
			DataSyncService.setKeepLiveInBackground(context, false)
			DataSyncService.stopLive(context)
			waitUntil(5_000) { DataSyncService.INSTANCE == null }
			ClaraBackgroundSync.cancel(context)
		}
	}

	private fun awaitCommandId(): String {
		var id: String? = null
		waitUntil(COMMAND_TIMEOUT_MS) {
			MirrorDb(context).use { db ->
				id = db.phoneNotificationCommandDeliveries().entries.firstOrNull { it.value.status == "awaiting" }?.key
			}
			id != null
		}
		return checkNotNull(id)
	}

	private fun fixtureRecordCount(active: Boolean): Int =
		MirrorDb(context).use { db ->
			db.readableDatabase.rawQuery(
				"SELECT COUNT(*) FROM phone_notification_records WHERE package_name = ? AND active = ?",
				arrayOf(FIXTURE_PACKAGE, if (active) "1" else "0"),
			).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) }
		}

	private fun fixtureUpdatedAt(): Long =
		MirrorDb(context).use { db ->
			db.readableDatabase.rawQuery(
				"SELECT COALESCE(MAX(updated_at), 0) FROM phone_notification_records WHERE package_name = ?",
				arrayOf(FIXTURE_PACKAGE),
			).use { cursor -> cursor.moveToFirst(); cursor.getLong(0) }
		}

	private fun awaitOutboxDrained() {
		DataSyncService.INSTANCE?.nudgeWrites()
		waitUntil(WRITE_TIMEOUT_MS) {
			val service = DataSyncService.INSTANCE ?: return@waitUntil false
			val operations = setOf("phone.notification.upsert", "phone.notification.remove", "phone.notification.command.result")
			service.db.pendingOutbox(limit = 300, now = Long.MAX_VALUE).none { it.op in operations } &&
				service.db.failedOutbox().none { it.op in operations }
		}
	}

	private fun shell(command: String): String =
		ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command))
			.bufferedReader()
			.use { it.readText() }

	private fun waitUntil(
		timeoutMillis: Long,
		condition: () -> Boolean,
	) {
		val deadline = SystemClock.elapsedRealtime() + timeoutMillis
		while (!condition() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
		assertTrue("Condition still not satisfied after $timeoutMillis ms", condition())
	}

	private companion object {
		const val ARG_LIVE_NOTIFICATIONS = "liveNotifications"
		const val ARG_PAIRING_PAYLOAD = "pairingPayloadBase64"
		const val FIXTURE_PACKAGE = "clara.release.smoke"
		const val FIXTURE_RECEIVER = "$FIXTURE_PACKAGE/.TestNotificationReceiver"
		const val CONNECTION_TIMEOUT_MS = 4 * 60_000L
		const val CALLBACK_TIMEOUT_MS = 30_000L
		const val COMMAND_TIMEOUT_MS = 240_000L
		const val WRITE_TIMEOUT_MS = 120_000L
	}
}
