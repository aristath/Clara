package clara.app.ui.design

import androidx.compose.ui.graphics.Color
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ClaraThemeTest {
	@Test
	fun `all four official flavors are selectable and storage is stable`() {
		assertEquals(listOf("Latte", "Frappé", "Macchiato", "Mocha"), ClaraPalette.entries.map { it.displayName })
		ClaraPalette.entries.forEach { palette ->
			assertEquals(palette, ClaraPalette.fromStored(palette.name))
			assertEquals(palette, ClaraPalette.fromStored(palette.name.lowercase()))
		}
		assertEquals(ClaraPalette.MOCHA, ClaraPalette.fromStored(null))
		assertEquals(ClaraPalette.MOCHA, ClaraPalette.fromStored("old-or-corrupt-value"))
	}

	@Test
	fun `material roles come entirely from each Catppuccin flavor`() {
		val oldTeal = Color(0xFF2E7D67)
		ClaraPalette.entries.forEach { palette ->
			val colors = palette.colors
			val scheme = palette.scheme()
			assertEquals(colors.mauve, scheme.primary)
			assertEquals(colors.blue, scheme.secondary)
			assertEquals(colors.peach, scheme.tertiary)
			assertEquals(colors.red, scheme.error)
			assertEquals(colors.base, scheme.background)
			assertEquals(colors.text, scheme.onBackground)
			assertEquals(colors.surface0, scheme.surfaceVariant)
			assertEquals(colors.overlay0, scheme.outline)
			assertNotEquals(oldTeal, scheme.primary)
		}
		assertFalse(ClaraPalette.LATTE.dark)
		assertTrue(ClaraPalette.entries.filterNot { it == ClaraPalette.LATTE }.all { it.dark })
	}
}
