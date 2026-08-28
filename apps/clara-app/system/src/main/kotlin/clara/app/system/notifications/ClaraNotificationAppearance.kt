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

/** Applies the selected Catppuccin flavor to Android-owned Clara surfaces. */
object ClaraNotificationAppearance {
	fun accent(context: Context): Int = notificationAccent(ClaraAppearancePreference.storedPalette(context))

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

internal fun notificationAccent(storedPalette: String?): Int =
	when (storedPalette?.uppercase(Locale.ROOT)) {
		"LATTE" -> 0xFF8839EF.toInt()
		"FRAPPE" -> 0xFFCA9EE6.toInt()
		"MACCHIATO" -> 0xFFC6A0F6.toInt()
		else -> 0xFFCBA6F7.toInt()
	}
