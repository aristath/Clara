package clara.app.system.notifications

import kotlin.test.Test
import kotlin.test.assertEquals

class ClaraNotificationAppearanceTest {
	@Test
	fun `every stored Catppuccin flavor selects its exact mauve accent`() {
		assertEquals(0xFF8839EF.toInt(), androidPalette("LATTE").accent)
		assertEquals(0xFFCA9EE6.toInt(), androidPalette("frappe").accent)
		assertEquals(0xFFC6A0F6.toInt(), androidPalette("Macchiato").accent)
		assertEquals(0xFFCBA6F7.toInt(), androidPalette("MOCHA").accent)
	}

	@Test
	fun `every Android owned surface receives the exact readable flavor pair`() {
		val palettes =
			mapOf(
				"LATTE" to (0xFFEFF1F5.toInt() to 0xFF4C4F69.toInt()),
				"FRAPPE" to (0xFF303446.toInt() to 0xFFC6D0F5.toInt()),
				"MACCHIATO" to (0xFF24273A.toInt() to 0xFFCAD3F5.toInt()),
				"MOCHA" to (0xFF1E1E2E.toInt() to 0xFFCDD6F4.toInt()),
			)

		for ((name, expected) in palettes) {
			val palette = androidPalette(name)
			assertEquals(expected.first, palette.base, name)
			assertEquals(expected.second, palette.text, name)
			assertEquals(true, contrastRatio(palette.base, palette.text) >= 4.5, name)
		}
	}

	@Test
	fun `missing and malformed preferences fail to the complete default flavor`() {
		assertEquals(androidPalette("MOCHA"), androidPalette(null))
		assertEquals(androidPalette("MOCHA"), androidPalette("unknown"))
	}

	private fun contrastRatio(first: Int, second: Int): Double {
		fun luminance(color: Int): Double {
			fun channel(shift: Int): Double {
				val value = ((color shr shift) and 0xFF) / 255.0
				return if (value <= 0.03928) value / 12.92 else Math.pow((value + 0.055) / 1.055, 2.4)
			}
			return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
		}
		val lighter = maxOf(luminance(first), luminance(second))
		val darker = minOf(luminance(first), luminance(second))
		return (lighter + 0.05) / (darker + 0.05)
	}
}
