package clara.app.ui.design

import android.app.Activity
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.material3.Typography
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat

val Ink = Color(0xFF101312)
val Paper = Color(0xFFF4F2E9)
val Moss = Color(0xFF2E7D67)
val Mint = Color(0xFF9FE3C7)
val Amber = Color(0xFFD99A32)
val Coral = Color(0xFFCB5C52)

private val LightColors =
	lightColorScheme(
		primary = Moss,
		onPrimary = Color.White,
		primaryContainer = Mint.copy(alpha = 0.56f),
		onPrimaryContainer = Ink,
		secondary = Color(0xFF49655C),
		background = Paper,
		onBackground = Ink,
		surface = Color(0xFFFAF8F1),
		onSurface = Ink,
		surfaceVariant = Color(0xFFE8E6DD),
		onSurfaceVariant = Color(0xFF454A47),
		error = Coral,
		outline = Color(0xFF777C78),
	)

private val DarkColors =
	darkColorScheme(
		primary = Mint,
		onPrimary = Color(0xFF07382C),
		primaryContainer = Color(0xFF205D4D),
		onPrimaryContainer = Color(0xFFD0F8E7),
		secondary = Color(0xFFAFCFC3),
		background = Ink,
		onBackground = Paper,
		surface = Color(0xFF171B19),
		onSurface = Paper,
		surfaceVariant = Color(0xFF272C29),
		onSurfaceVariant = Color(0xFFC4C9C4),
		error = Color(0xFFFFB4AB),
		outline = Color(0xFF8E938F),
	)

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
	darkTheme: Boolean = isSystemInDarkTheme(),
	content: @Composable () -> Unit,
) {
	val view = LocalView.current
	if (!view.isInEditMode) {
		SideEffect {
			val window = (view.context as Activity).window
			WindowCompat.getInsetsController(window, view).isAppearanceLightStatusBars = !darkTheme
			WindowCompat.getInsetsController(window, view).isAppearanceLightNavigationBars = !darkTheme
		}
	}
	MaterialTheme(
		colorScheme = if (darkTheme) DarkColors else LightColors,
		typography = ClaraTypography,
		content = content,
	)
}
