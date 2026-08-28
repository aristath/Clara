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
	val rosewater: Color,
	val flamingo: Color,
	val pink: Color,
	val mauve: Color,
	val red: Color,
	val maroon: Color,
	val peach: Color,
	val yellow: Color,
	val green: Color,
	val teal: Color,
	val sky: Color,
	val sapphire: Color,
	val blue: Color,
	val lavender: Color,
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
			rosewater = Color(0xFFDC8A78), flamingo = Color(0xFFDD7878), pink = Color(0xFFEA76CB),
			mauve = Color(0xFF8839EF), red = Color(0xFFD20F39), maroon = Color(0xFFE64553),
			peach = Color(0xFFFE640B), yellow = Color(0xFFDF8E1D), green = Color(0xFF40A02B),
			teal = Color(0xFF179299), sky = Color(0xFF04A5E5), sapphire = Color(0xFF209FB5),
			blue = Color(0xFF1E66F5), lavender = Color(0xFF7287FD),
			text = Color(0xFF4C4F69), subtext0 = Color(0xFF6C6F85), overlay0 = Color(0xFF9CA0B0),
			surface0 = Color(0xFFCCD0DA), surface1 = Color(0xFFBCC0CC), surface2 = Color(0xFFACB0BE),
			base = Color(0xFFEFF1F5), mantle = Color(0xFFE6E9EF), crust = Color(0xFFDCE0E8),
		),
	),
	FRAPPE(
		"Frappé",
		true,
		CatppuccinColors(
			rosewater = Color(0xFFF2D5CF), flamingo = Color(0xFFEEBEBE), pink = Color(0xFFF4B8E4),
			mauve = Color(0xFFCA9EE6), red = Color(0xFFE78284), maroon = Color(0xFFEA999C),
			peach = Color(0xFFEF9F76), yellow = Color(0xFFE5C890), green = Color(0xFFA6D189),
			teal = Color(0xFF81C8BE), sky = Color(0xFF99D1DB), sapphire = Color(0xFF85C1DC),
			blue = Color(0xFF8CAAEE), lavender = Color(0xFFBABBF1),
			text = Color(0xFFC6D0F5), subtext0 = Color(0xFFA5ADCE), overlay0 = Color(0xFF737994),
			surface0 = Color(0xFF414559), surface1 = Color(0xFF51576D), surface2 = Color(0xFF626880),
			base = Color(0xFF303446), mantle = Color(0xFF292C3C), crust = Color(0xFF232634),
		),
	),
	MACCHIATO(
		"Macchiato",
		true,
		CatppuccinColors(
			rosewater = Color(0xFFF4DBD6), flamingo = Color(0xFFF0C6C6), pink = Color(0xFFF5BDE6),
			mauve = Color(0xFFC6A0F6), red = Color(0xFFED8796), maroon = Color(0xFFEE99A0),
			peach = Color(0xFFF5A97F), yellow = Color(0xFFEED49F), green = Color(0xFFA6DA95),
			teal = Color(0xFF8BD5CA), sky = Color(0xFF91D7E3), sapphire = Color(0xFF7DC4E4),
			blue = Color(0xFF8AADF4), lavender = Color(0xFFB7BDF8),
			text = Color(0xFFCAD3F5), subtext0 = Color(0xFFA5ADCB), overlay0 = Color(0xFF6E738D),
			surface0 = Color(0xFF363A4F), surface1 = Color(0xFF494D64), surface2 = Color(0xFF5B6078),
			base = Color(0xFF24273A), mantle = Color(0xFF1E2030), crust = Color(0xFF181926),
		),
	),
	MOCHA(
		"Mocha",
		true,
		CatppuccinColors(
			rosewater = Color(0xFFF5E0DC), flamingo = Color(0xFFF2CDCD), pink = Color(0xFFF5C2E7),
			mauve = Color(0xFFCBA6F7), red = Color(0xFFF38BA8), maroon = Color(0xFFEBA0AC),
			peach = Color(0xFFFAB387), yellow = Color(0xFFF9E2AF), green = Color(0xFFA6E3A1),
			teal = Color(0xFF94E2D5), sky = Color(0xFF89DCEB), sapphire = Color(0xFF74C7EC),
			blue = Color(0xFF89B4FA), lavender = Color(0xFFB4BEFE),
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

	fun save(context: Context, palette: ClaraPalette): Boolean =
		context.applicationContext
			.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
			.edit()
			.putString(PALETTE, palette.name)
			.commit()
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
