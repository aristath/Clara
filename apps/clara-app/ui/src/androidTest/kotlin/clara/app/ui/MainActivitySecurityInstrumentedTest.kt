package clara.app.ui

import android.content.pm.ApplicationInfo
import android.content.ComponentName
import android.content.pm.PackageManager
import android.content.Intent
import android.net.Uri
import android.view.WindowManager
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.health.connect.client.permission.HealthPermission
import clara.app.system.health.PhoneHealthCatalog
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MainActivitySecurityInstrumentedTest {
	@Test
	fun allowsScreenshotsButDisablesBackupsAndCleartextTraffic() {
		ActivityScenario.launch(MainActivity::class.java).use { scenario ->
			scenario.onActivity { activity ->
				val flags = activity.window.attributes.flags
				assertEquals(0, flags and WindowManager.LayoutParams.FLAG_SECURE)
			}
		}

		val context = ApplicationProvider.getApplicationContext<android.content.Context>()
		val appInfo = context.packageManager.getApplicationInfo(context.packageName, 0)
		assertEquals(0, appInfo.flags and ApplicationInfo.FLAG_ALLOW_BACKUP)
		assertEquals(0, appInfo.flags and ApplicationInfo.FLAG_USES_CLEARTEXT_TRAFFIC)
	}

	@Test
	fun communicationHandoffsStayInternalAndRequestNoRestrictedPhoneRoles() {
		val context = ApplicationProvider.getApplicationContext<android.content.Context>()
		val manager = context.packageManager
		val activity =
			manager.getActivityInfo(
				ComponentName(context, clara.app.system.device.DeviceCommandActivity::class.java),
				PackageManager.ComponentInfoFlags.of(0),
			)
		assertFalse(activity.exported)
		val requested = manager.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(PackageManager.GET_PERMISSIONS.toLong())).requestedPermissions.orEmpty().toSet()
		assertTrue(
			requested.intersect(
				setOf(
					"android.permission.READ_SMS",
					"android.permission.SEND_SMS",
					"android.permission.RECEIVE_SMS",
					"android.permission.READ_CALL_LOG",
					"android.permission.WRITE_CALL_LOG",
				),
			).isEmpty(),
		)
		assertTrue("Direct call placement uses only Android's narrow runtime call permission", "android.permission.CALL_PHONE" in requested)
		assertTrue("Clock handoffs require Android's normal SET_ALARM permission", "com.android.alarm.permission.SET_ALARM" in requested)
		assertTrue("Direct audio control requires Android's normal audio-settings permission", "android.permission.MODIFY_AUDIO_SETTINGS" in requested)
		assertTrue("Do Not Disturb remains behind Android's special policy access", "android.permission.ACCESS_NOTIFICATION_POLICY" in requested)
	}

	@Test
	fun exposesCompleteShareAndSelectedTextEntryPoints() {
		val context = ApplicationProvider.getApplicationContext<android.content.Context>()
		val manager = context.packageManager
		val share = Intent(Intent.ACTION_SEND).setType("application/pdf")
		val multi = Intent(Intent.ACTION_SEND_MULTIPLE).setType("audio/*")
		val process = Intent(Intent.ACTION_PROCESS_TEXT).setType("text/plain")

		assertTrue(manager.queryIntentActivities(share, 0).any { it.activityInfo.packageName == context.packageName })
		assertTrue(manager.queryIntentActivities(multi, 0).any { it.activityInfo.packageName == context.packageName })
		val processTarget = manager.queryIntentActivities(process, 0).single { it.activityInfo.packageName == context.packageName }
		assertEquals("Ask Clara", processTarget.loadLabel(manager).toString())

		val invocation =
			clara.app.ui.invocation.invocationFromIntent(
				Intent(Intent.ACTION_SEND_MULTIPLE)
					.setType("application/octet-stream")
					.putParcelableArrayListExtra(
						Intent.EXTRA_STREAM,
						arrayListOf(Uri.parse("content://provider/document"), Uri.parse("file:///private")),
					),
				capturedAt = 9,
			)
		checkNotNull(invocation)
		assertEquals(listOf("content://provider/document"), invocation.streams)
		assertEquals(1, invocation.rejectedStreamCount)
	}

	@Test
	fun healthConnectAuthorityAndDisclosureAreCompleteAndSystemProtected() {
		val context = ApplicationProvider.getApplicationContext<android.content.Context>()
		val manager = context.packageManager
		val requested =
			manager
				.getPackageInfo(
					context.packageName,
					PackageManager.PackageInfoFlags.of(PackageManager.GET_PERMISSIONS.toLong()),
				).requestedPermissions.orEmpty().toSet()
		val catalogPermissions =
			PhoneHealthCatalog.records.flatMap { listOf(it.readPermission, it.writePermission) }.toSet() +
				setOf(
					HealthPermission.PERMISSION_READ_HEALTH_DATA_HISTORY,
					HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND,
				)
		assertTrue(requested.containsAll(catalogPermissions))

		val disclosure =
			Intent("android.intent.action.VIEW_PERMISSION_USAGE")
				.addCategory("android.intent.category.HEALTH_PERMISSIONS")
		val target =
			manager
				.queryIntentActivities(disclosure, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_ALL.toLong()))
				.single { it.activityInfo.packageName == context.packageName }
		assertEquals("android.permission.START_VIEW_PERMISSION_USAGE", target.activityInfo.permission)
		assertTrue(target.activityInfo.exported)
	}

	@Test
	fun consumedInvocationRemovesExternalContentWithoutDroppingFrameworkBookkeeping() {
		val intent =
			Intent(Intent.ACTION_SEND)
				.setType("text/plain")
				.putExtra(Intent.EXTRA_TEXT, "private")
				.putExtra("framework.launch.token", "keep")
		val sanitized = sanitizeConsumedInvocationIntent(intent, clara.app.ui.navigation.AppDestination.CHAT)

		assertEquals(Intent.ACTION_MAIN, sanitized.action)
		assertEquals(null, sanitized.type)
		assertEquals(null, sanitized.getStringExtra(Intent.EXTRA_TEXT))
		assertEquals("keep", sanitized.getStringExtra("framework.launch.token"))
		assertEquals("CHAT", sanitized.getStringExtra(MainActivity.EXTRA_DESTINATION))
	}
}
