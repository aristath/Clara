package clara.app.ui.design

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ClaraPalettePreferenceInstrumentedTest {
	@Test
	fun selectedFlavorSurvivesARealPreferenceReload() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		ClaraPalette.entries.forEach { palette ->
			assertTrue(ClaraPalettePreference.save(context, palette))
			assertEquals(palette, ClaraPalettePreference.load(context))
		}
		assertTrue(ClaraPalettePreference.save(context, ClaraPalette.Default))
	}
}
