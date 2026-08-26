package clara.app.system.notifications

import android.content.Context
import android.util.Base64
import androidx.core.content.edit

class PhoneNotificationSettings(
	context: Context,
) {
	private val preferences = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

	fun preferences(): NotificationCapturePreferences =
		NotificationCapturePreferences(
			enabled = preferences.getBoolean(KEY_ENABLED, false),
			includeSensitive = preferences.getBoolean(KEY_SENSITIVE, false),
			includeOngoing = preferences.getBoolean(KEY_ONGOING, false),
			includeSystem = preferences.getBoolean(KEY_SYSTEM, false),
			retentionDays = preferences.getInt(KEY_RETENTION_DAYS, DEFAULT_RETENTION_DAYS).coerceIn(1, MAX_RETENTION_DAYS),
		)

	fun setEnabled(enabled: Boolean) = preferences.edit { putBoolean(KEY_ENABLED, enabled) }

	fun setIncludeSensitive(enabled: Boolean) = preferences.edit { putBoolean(KEY_SENSITIVE, enabled) }

	fun setIncludeOngoing(enabled: Boolean) = preferences.edit { putBoolean(KEY_ONGOING, enabled) }

	fun setIncludeSystem(enabled: Boolean) = preferences.edit { putBoolean(KEY_SYSTEM, enabled) }

	fun setRetentionDays(days: Int) = preferences.edit { putInt(KEY_RETENTION_DAYS, days.coerceIn(1, MAX_RETENTION_DAYS)) }

	fun lastSyncedAt(): Long? = preferences.getLong(KEY_LAST_SYNCED_AT, 0).takeIf { it > 0 }

	fun markSynced(at: Long = System.currentTimeMillis()) {
		require(at > 0)
		preferences.edit { putLong(KEY_LAST_SYNCED_AT, at) }
	}

	fun clear() = preferences.edit { clear() }

	fun appMode(packageName: String): NotificationCaptureMode = mode(APP_PREFIX + encode(packageName))

	fun channelMode(
		packageName: String,
		channelId: String,
	): NotificationCaptureMode = mode(CHANNEL_PREFIX + encode("$packageName\n$channelId"))

	fun setAppMode(
		packageName: String,
		mode: NotificationCaptureMode,
	) = setMode(APP_PREFIX + encode(packageName), mode)

	fun setChannelMode(
		packageName: String,
		channelId: String,
		mode: NotificationCaptureMode,
	) = setMode(CHANNEL_PREFIX + encode("$packageName\n$channelId"), mode)

	private fun mode(key: String): NotificationCaptureMode =
		runCatching { NotificationCaptureMode.valueOf(preferences.getString(key, null).orEmpty()) }
			.getOrDefault(NotificationCaptureMode.DEFAULT)

	private fun setMode(
		key: String,
		mode: NotificationCaptureMode,
	) {
		preferences.edit {
			if (mode == NotificationCaptureMode.DEFAULT) remove(key) else putString(key, mode.name)
		}
	}

	companion object {
		private const val PREFS = "phone_notification_awareness"
		private const val KEY_ENABLED = "enabled"
		private const val KEY_SENSITIVE = "include_sensitive"
		private const val KEY_ONGOING = "include_ongoing"
		private const val KEY_SYSTEM = "include_system"
		private const val KEY_RETENTION_DAYS = "retention_days"
		private const val KEY_LAST_SYNCED_AT = "last_synced_at"
		const val DEFAULT_RETENTION_DAYS = 30
		const val MAX_RETENTION_DAYS = 3_650
		private const val APP_PREFIX = "app:"
		private const val CHANNEL_PREFIX = "channel:"

		private fun encode(value: String): String =
			Base64.encodeToString(value.toByteArray(Charsets.UTF_8), Base64.NO_WRAP or Base64.URL_SAFE)
	}
}
