package clara.app.ui.design

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Test

class ClaraPalettePreferenceInstrumentedTest {
	@Test
	fun selectedFlavorSurvivesARealPreferenceReload() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		ClaraPalette.entries.forEach { palette ->
			ClaraPalettePreference.save(context, palette)
			assertEquals(palette, ClaraPalettePreference.load(context))
		}
		ClaraPalettePreference.save(context, ClaraPalette.Default)
	}
}
