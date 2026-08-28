package clara.app.system.notifications

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import androidx.core.app.NotificationCompat
import java.util.Locale

object ClaraAppearancePreference {
	private const val PREFERENCES = "appearance_preferences"
	private const val PALETTE = "palette"

	fun storedPalette(context: Context): String? =
		context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).getString(PALETTE, null)

	fun savePalette(context: Context, palette: String): Boolean =
		context.applicationContext
			.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
			.edit()
			.putString(PALETTE, palette)
			.commit()
}

data class ClaraAndroidPalette(
	val accent: Int,
	val base: Int,
	val text: Int,
)

object ClaraAndroidAppearance {
	fun palette(context: Context): ClaraAndroidPalette = androidPalette(ClaraAppearancePreference.storedPalette(context))
}

/** Applies the selected Catppuccin flavor to Android-owned Clara surfaces. */
object ClaraNotificationAppearance {
	fun accent(context: Context): Int = ClaraAndroidAppearance.palette(context).accent

	/** Retints already posted Clara notifications without replaying their alert. */
	fun refreshActive(context: Context): Int {
		val manager = context.getSystemService(NotificationManager::class.java)
		val accent = accent(context)
		var refreshed = 0
		for (active in manager.activeNotifications) {
			if (
				runCatching {
					val notification =
						active.notification.clone().apply {
							color = accent
							flags = flags or Notification.FLAG_ONLY_ALERT_ONCE
						}
					manager.notify(active.tag, active.id, notification)
				}.isSuccess
			) {
				refreshed += 1
			}
		}
		return refreshed
	}
}

fun NotificationCompat.Builder.withClaraAppearance(context: Context): NotificationCompat.Builder =
	setColor(ClaraNotificationAppearance.accent(context))

internal fun androidPalette(storedPalette: String?): ClaraAndroidPalette =
	when (storedPalette?.uppercase(Locale.ROOT)) {
		"LATTE" -> ClaraAndroidPalette(0xFF8839EF.toInt(), 0xFFEFF1F5.toInt(), 0xFF4C4F69.toInt())
		"FRAPPE" -> ClaraAndroidPalette(0xFFCA9EE6.toInt(), 0xFF303446.toInt(), 0xFFC6D0F5.toInt())
		"MACCHIATO" -> ClaraAndroidPalette(0xFFC6A0F6.toInt(), 0xFF24273A.toInt(), 0xFFCAD3F5.toInt())
		else -> ClaraAndroidPalette(0xFFCBA6F7.toInt(), 0xFF1E1E2E.toInt(), 0xFFCDD6F4.toInt())
	}
