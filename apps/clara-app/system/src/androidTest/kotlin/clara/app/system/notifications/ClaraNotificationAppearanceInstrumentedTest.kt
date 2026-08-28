package clara.app.system.notifications

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import androidx.core.app.NotificationCompat
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.R
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ClaraNotificationAppearanceInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<Context>()
	private val manager = context.getSystemService(NotificationManager::class.java)

	@Before
	fun prepare() {
		runCatching {
			InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
				context.packageName,
				Manifest.permission.POST_NOTIFICATIONS,
			)
		}
		manager.createNotificationChannel(NotificationChannel(CHANNEL, "Appearance test", NotificationManager.IMPORTANCE_LOW))
		manager.cancel(TAG, NOTIFICATION_ID)
	}

	@After
	fun clean() {
		manager.cancel(TAG, NOTIFICATION_ID)
		manager.deleteNotificationChannel(CHANNEL)
		ClaraAppearancePreference.savePalette(context, "MOCHA")
	}

	@Test
	fun selectedFlavorColorsNewAndAlreadyPostedNotifications() {
		assertTrue(ClaraAppearancePreference.savePalette(context, "MOCHA"))
		val notification =
			NotificationCompat
				.Builder(context, CHANNEL)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara")
				.build()
		assertEquals(0xFFCBA6F7.toInt(), notification.color)

		manager.notify(TAG, NOTIFICATION_ID, notification)
		activeNotification(0xFFCBA6F7.toInt())
		assertTrue(ClaraAppearancePreference.savePalette(context, "LATTE"))
		val androidPalette = ClaraAndroidAppearance.palette(context)
		assertEquals(0xFFEFF1F5.toInt(), androidPalette.base)
		assertEquals(0xFF4C4F69.toInt(), androidPalette.text)
		ClaraNotificationAppearance.refreshActive(context)

		val refreshed = activeNotification(0xFF8839EF.toInt())
		assertEquals(0xFF8839EF.toInt(), refreshed.color)
		assertTrue(refreshed.flags and Notification.FLAG_ONLY_ALERT_ONCE != 0)
	}

	private fun activeNotification(expectedColor: Int): Notification {
		val deadline = System.currentTimeMillis() + 5_000
		do {
			val notification =
				manager.activeNotifications
					.firstOrNull { it.tag == TAG && it.id == NOTIFICATION_ID }
					?.notification
			if (notification?.color == expectedColor) return notification
			Thread.sleep(25)
		} while (System.currentTimeMillis() < deadline)
		error("Notification $TAG/$NOTIFICATION_ID did not reach color ${expectedColor.toUInt().toString(16)}")
	}

	private companion object {
		const val CHANNEL = "clara_appearance_test"
		const val TAG = "clara:appearance:test"
		const val NOTIFICATION_ID = 70_001
	}
}
