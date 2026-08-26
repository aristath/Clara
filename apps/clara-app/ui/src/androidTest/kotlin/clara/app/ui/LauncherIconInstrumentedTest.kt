package clara.app.ui

import android.graphics.drawable.AdaptiveIconDrawable
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LauncherIconInstrumentedTest {
	@Test
	fun packagedLauncherIconsHaveAdaptiveAndThemedLayers() {
		val context = ApplicationProvider.getApplicationContext<android.content.Context>()
		val applicationInfo = context.applicationInfo

		assertNotEquals(0, applicationInfo.icon)
		listOf(R.mipmap.ic_launcher, R.mipmap.ic_launcher_round).forEach { iconResource ->
			val icon = context.getDrawable(iconResource)
			assertTrue(icon is AdaptiveIconDrawable)
			icon as AdaptiveIconDrawable
			assertNotNull(icon.background)
			assertNotNull(icon.foreground)
			assertNotNull(icon.monochrome)
		}
	}
}
