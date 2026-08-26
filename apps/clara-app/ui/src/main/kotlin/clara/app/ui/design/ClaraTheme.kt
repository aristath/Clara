package clara.app.ui.design

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat

@Immutable
data class CatppuccinColors(
	val mauve: Color,
	val blue: Color,
	val peach: Color,
	val red: Color,
	val green: Color,
	val yellow: Color,
	val text: Color,
	val subtext0: Color,
	val overlay0: Color,
	val surface0: Color,
	val surface1: Color,
	val surface2: Color,
	val base: Color,
	val mantle: Color,
	val crust: Color,
)

enum class ClaraPalette(
	val displayName: String,
	val dark: Boolean,
	val colors: CatppuccinColors,
) {
	LATTE(
		"Latte",
		false,
		CatppuccinColors(
			mauve = Color(0xFF8839EF), blue = Color(0xFF1E66F5), peach = Color(0xFFFE640B),
			red = Color(0xFFD20F39), green = Color(0xFF40A02B), yellow = Color(0xFFDF8E1D),
			text = Color(0xFF4C4F69), subtext0 = Color(0xFF6C6F85), overlay0 = Color(0xFF9CA0B0),
			surface0 = Color(0xFFCCD0DA), surface1 = Color(0xFFBCC0CC), surface2 = Color(0xFFACB0BE),
			base = Color(0xFFEFF1F5), mantle = Color(0xFFE6E9EF), crust = Color(0xFFDCE0E8),
		),
	),
	FRAPPE(
		"Frappé",
		true,
		CatppuccinColors(
			mauve = Color(0xFFCA9EE6), blue = Color(0xFF8CAAEE), peach = Color(0xFFEF9F76),
			red = Color(0xFFE78284), green = Color(0xFFA6D189), yellow = Color(0xFFE5C890),
			text = Color(0xFFC6D0F5), subtext0 = Color(0xFFA5ADCE), overlay0 = Color(0xFF737994),
			surface0 = Color(0xFF414559), surface1 = Color(0xFF51576D), surface2 = Color(0xFF626880),
			base = Color(0xFF303446), mantle = Color(0xFF292C3C), crust = Color(0xFF232634),
		),
	),
	MACCHIATO(
		"Macchiato",
		true,
		CatppuccinColors(
			mauve = Color(0xFFC6A0F6), blue = Color(0xFF8AADF4), peach = Color(0xFFF5A97F),
			red = Color(0xFFED8796), green = Color(0xFFA6DA95), yellow = Color(0xFFEED49F),
			text = Color(0xFFCAD3F5), subtext0 = Color(0xFFA5ADCB), overlay0 = Color(0xFF6E738D),
			surface0 = Color(0xFF363A4F), surface1 = Color(0xFF494D64), surface2 = Color(0xFF5B6078),
			base = Color(0xFF24273A), mantle = Color(0xFF1E2030), crust = Color(0xFF181926),
		),
	),
	MOCHA(
		"Mocha",
		true,
		CatppuccinColors(
			mauve = Color(0xFFCBA6F7), blue = Color(0xFF89B4FA), peach = Color(0xFFFAB387),
			red = Color(0xFFF38BA8), green = Color(0xFFA6E3A1), yellow = Color(0xFFF9E2AF),
			text = Color(0xFFCDD6F4), subtext0 = Color(0xFFA6ADC8), overlay0 = Color(0xFF6C7086),
			surface0 = Color(0xFF313244), surface1 = Color(0xFF45475A), surface2 = Color(0xFF585B70),
			base = Color(0xFF1E1E2E), mantle = Color(0xFF181825), crust = Color(0xFF11111B),
		),
	),
	;

	companion object {
		val Default = MOCHA

		fun fromStored(value: String?): ClaraPalette =
			entries.firstOrNull { it.name.equals(value, ignoreCase = true) } ?: Default
	}
}

object ClaraPalettePreference {
	private const val PREFERENCES = "appearance_preferences"
	private const val PALETTE = "palette"

	fun load(context: Context): ClaraPalette =
		ClaraPalette.fromStored(context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).getString(PALETTE, null))

	fun save(context: Context, palette: ClaraPalette) {
		context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().putString(PALETTE, palette.name).apply()
	}
}

internal val LocalCatppuccinColors = staticCompositionLocalOf { ClaraPalette.Default.colors }

internal fun ClaraPalette.scheme(): ColorScheme {
	val c = colors
	return (if (dark) darkColorScheme() else lightColorScheme()).copy(
		primary = c.mauve,
		onPrimary = c.base,
		primaryContainer = c.surface1,
		onPrimaryContainer = c.text,
		inversePrimary = c.mauve,
		secondary = c.blue,
		onSecondary = c.base,
		secondaryContainer = c.surface0,
		onSecondaryContainer = c.text,
		tertiary = c.peach,
		onTertiary = c.crust,
		tertiaryContainer = c.surface1,
		onTertiaryContainer = c.text,
		background = c.base,
		onBackground = c.text,
		surface = c.base,
		onSurface = c.text,
		surfaceVariant = c.surface0,
		onSurfaceVariant = c.subtext0,
		surfaceTint = c.mauve,
		inverseSurface = c.text,
		inverseOnSurface = c.base,
		error = c.red,
		onError = c.base,
		errorContainer = c.surface1,
		onErrorContainer = c.red,
		outline = c.overlay0,
		outlineVariant = c.surface2,
		scrim = c.crust,
		surfaceBright = if (dark) c.surface0 else c.base,
		surfaceDim = if (dark) c.crust else c.mantle,
		surfaceContainer = c.surface0,
		surfaceContainerHigh = c.surface1,
		surfaceContainerHighest = c.surface2,
		surfaceContainerLow = c.mantle,
		surfaceContainerLowest = c.crust,
	)
}

private val ClaraTypography =
	Typography(
		headlineMedium = TextStyle(fontSize = 29.sp, lineHeight = 34.sp, fontWeight = FontWeight.SemiBold),
		headlineSmall = TextStyle(fontSize = 24.sp, lineHeight = 30.sp, fontWeight = FontWeight.SemiBold),
		titleLarge = TextStyle(fontSize = 21.sp, lineHeight = 27.sp, fontWeight = FontWeight.SemiBold),
		titleMedium = TextStyle(fontSize = 17.sp, lineHeight = 23.sp, fontWeight = FontWeight.SemiBold),
		bodyLarge = TextStyle(fontSize = 17.sp, lineHeight = 25.sp),
		bodyMedium = TextStyle(fontSize = 15.sp, lineHeight = 22.sp),
		labelLarge = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold),
		labelMedium = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 18.sp),
		labelSmall = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 16.sp),
	)

@Composable
fun ClaraTheme(
	palette: ClaraPalette = ClaraPalette.Default,
	content: @Composable () -> Unit,
) {
	val view = LocalView.current
	if (!view.isInEditMode) {
		SideEffect {
			val window = view.context.findActivity()?.window ?: return@SideEffect
			WindowCompat.getInsetsController(window, view).isAppearanceLightStatusBars = !palette.dark
			WindowCompat.getInsetsController(window, view).isAppearanceLightNavigationBars = !palette.dark
		}
	}
	androidx.compose.runtime.CompositionLocalProvider(LocalCatppuccinColors provides palette.colors) {
		MaterialTheme(
			colorScheme = palette.scheme(),
			typography = ClaraTypography,
			content = content,
		)
	}
}

private tailrec fun Context.findActivity(): Activity? =
	when (this) {
		is Activity -> this
		is ContextWrapper -> baseContext.findActivity()
		else -> null
	}
