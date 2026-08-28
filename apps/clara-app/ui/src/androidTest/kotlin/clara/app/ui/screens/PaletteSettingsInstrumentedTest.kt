package clara.app.ui.screens

import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.system.data.ClaraRepository
import clara.app.ui.design.ClaraPalette
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class PaletteSettingsInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun everyFlavorCanBeSelectedAndRecolorsTheAppImmediately() {
		var selected by mutableStateOf(ClaraPalette.MOCHA)
		var primary = Color.Unspecified
		val repository =
			ClaraRepository(
				FakeSystemSource(
					mapOf("settings.get" to settingsSnapshot()),
				),
			)
		compose.setContent {
			ClaraTheme(selected) {
				primary = MaterialTheme.colorScheme.primary
				SettingsScreen(repository, selected) { selected = it; true }
			}
		}

		compose.onNodeWithText("Appearance").performClick()
		ClaraPalette.entries.forEach { palette ->
			compose.onNodeWithTag("palette:${palette.name.lowercase()}").performClick().assertIsSelected()
			compose.runOnIdle {
				assertEquals(palette, selected)
				assertEquals(palette.colors.mauve, primary)
			}
		}
	}

	@Test
	fun rejectedPaletteWriteKeepsTheLastDurableFlavor() {
		var selected by mutableStateOf(ClaraPalette.MOCHA)
		val repository = ClaraRepository(FakeSystemSource(mapOf("settings.get" to settingsSnapshot())))
		compose.setContent {
			ClaraTheme(selected) {
				SettingsScreen(repository, selected) { false }
			}
		}

		compose.onNodeWithText("Appearance").performClick()
		compose.onNodeWithTag("palette:latte").performClick().assertIsNotSelected()
		compose.onNodeWithTag("palette:mocha").assertIsSelected()
		compose.onNodeWithText("Couldn’t save the palette locally. Free storage and try again.").assertIsDisplayed()
		compose.runOnIdle { assertEquals(ClaraPalette.MOCHA, selected) }
	}
}
