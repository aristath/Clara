package clara.app.ui.design

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class TodoTagColorsTest {
	@Test
	fun `every Catppuccin flavor provides all fourteen tag accents`() {
		ClaraPalette.entries.forEach { palette ->
			assertEquals(14, palette.colors.todoTagAccents().distinct().size, palette.displayName)
			val generated = (0 until 1_000).map { requireNotNull(todoTagColors("tag-$it", palette.colors)).container }.distinct()
			assertEquals(14, generated.size, "${palette.displayName} stable tag hashing")
		}
	}

	@Test
	fun `tag colors are stable case insensitive and visibly tinted`() {
		ClaraPalette.entries.forEach { palette ->
			val first = requireNotNull(todoTagColors("  Work  ", palette.colors))
			val repeated = requireNotNull(todoTagColors("work", palette.colors))
			assertEquals(first, repeated, palette.displayName)
			assertNotEquals(palette.colors.base, first.container, palette.displayName)
		}
		assertNull(todoTagColors("   ", ClaraPalette.MOCHA.colors))
	}

	@Test
	fun `every generated tag remains readable in every palette`() {
		ClaraPalette.entries.forEach { palette ->
			(0 until 1_000).forEach { index ->
				val colors = requireNotNull(todoTagColors("tag-$index", palette.colors))
				assertTrue(
					contrastRatio(colors.content, colors.container) >= MINIMUM_TEXT_CONTRAST,
					"${palette.displayName} tag-$index contrast was ${contrastRatio(colors.content, colors.container)}",
				)
			}
		}
	}
}
