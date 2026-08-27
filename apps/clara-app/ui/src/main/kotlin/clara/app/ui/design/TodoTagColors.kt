package clara.app.ui.design

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance
import java.util.Locale

internal data class TodoTagColors(
	val container: Color,
	val content: Color,
)

internal fun todoTagColors(
	tag: String,
	palette: CatppuccinColors,
): TodoTagColors? {
	if (tag.isBlank()) return null
	val accents = palette.todoTagAccents()
	val accent = accents[Math.floorMod(stableTagHash(tag), accents.size)]
	val container = lerp(palette.base, accent, TODO_TAG_TINT)
	val preferredContent = palette.text
	val content =
		if (contrastRatio(preferredContent, container) >= MINIMUM_TEXT_CONTRAST) {
			preferredContent
		} else {
			listOf(palette.crust, palette.base, Color.Black, Color.White).maxBy { contrastRatio(it, container) }
		}
	return TodoTagColors(container = container, content = content)
}

internal fun contrastRatio(
	first: Color,
	second: Color,
): Float {
	val lighter = maxOf(first.luminance(), second.luminance())
	val darker = minOf(first.luminance(), second.luminance())
	return (lighter + 0.05f) / (darker + 0.05f)
}

internal fun CatppuccinColors.todoTagAccents(): List<Color> =
	listOf(rosewater, flamingo, pink, mauve, red, maroon, peach, yellow, green, teal, sky, sapphire, blue, lavender)

private fun stableTagHash(tag: String): Int =
	tag.trim().lowercase(Locale.ROOT).fold(0) { hash, character -> 31 * hash + character.code }

private const val TODO_TAG_TINT = 0.22f
internal const val MINIMUM_TEXT_CONTRAST = 4.5f
