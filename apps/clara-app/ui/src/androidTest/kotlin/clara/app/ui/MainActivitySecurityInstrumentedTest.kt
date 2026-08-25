package clara.app.ui

import android.content.pm.ApplicationInfo
import android.view.WindowManager
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MainActivitySecurityInstrumentedTest {
	@Test
	fun excludesClaraContentFromScreenshotsRecentsAndBackups() {
		ActivityScenario.launch(MainActivity::class.java).use { scenario ->
			scenario.onActivity { activity ->
				val flags = activity.window.attributes.flags
				assertTrue(flags and WindowManager.LayoutParams.FLAG_SECURE != 0)
			}
		}

		val context = ApplicationProvider.getApplicationContext<android.content.Context>()
		val appInfo = context.packageManager.getApplicationInfo(context.packageName, 0)
		assertEquals(0, appInfo.flags and ApplicationInfo.FLAG_ALLOW_BACKUP)
	}
}
