package clara.app.system.notifications

import android.app.Notification

enum class NotificationCaptureMode {
	DEFAULT,
	INCLUDE,
	EXCLUDE,
}

data class NotificationCapturePreferences(
	val enabled: Boolean = false,
	val includeSensitive: Boolean = false,
	val includeOngoing: Boolean = false,
	val includeSystem: Boolean = false,
	val retentionDays: Int = 30,
)

data class PhoneNotificationPreview(
	val appName: String,
	val title: String?,
	val text: String?,
)

data class PhoneNotificationStatus(
	val retained: Int = 0,
	val active: Int = 0,
	val pending: Int = 0,
	val failed: Int = 0,
	val lastCollectedAt: Long? = null,
	val lastSyncedAt: Long? = null,
)

data class NotificationCaptureCandidate(
	val packageName: String,
	val channelId: String,
	val category: String?,
	val ongoing: Boolean,
	val groupSummary: Boolean,
	val systemSource: Boolean,
)

enum class NotificationCaptureExclusion {
	DISABLED,
	CLARA,
	GROUP_SUMMARY,
	SOURCE_RULE,
	SENSITIVE,
	ONGOING,
	SYSTEM,
}

data class NotificationCaptureDecision(
	val capture: Boolean,
	val exclusion: NotificationCaptureExclusion? = null,
)

class PhoneNotificationPolicy(
	private val claraPackageName: String,
) {
	fun decide(
		candidate: NotificationCaptureCandidate,
		preferences: NotificationCapturePreferences,
		appMode: NotificationCaptureMode = NotificationCaptureMode.DEFAULT,
		channelMode: NotificationCaptureMode = NotificationCaptureMode.DEFAULT,
	): NotificationCaptureDecision {
		if (!preferences.enabled) return excluded(NotificationCaptureExclusion.DISABLED)
		if (candidate.packageName == claraPackageName) return excluded(NotificationCaptureExclusion.CLARA)
		if (candidate.groupSummary) return excluded(NotificationCaptureExclusion.GROUP_SUMMARY)
		val mode = channelMode.takeUnless { it == NotificationCaptureMode.DEFAULT } ?: appMode
		if (mode == NotificationCaptureMode.EXCLUDE) return excluded(NotificationCaptureExclusion.SOURCE_RULE)
		if (mode == NotificationCaptureMode.INCLUDE) return NotificationCaptureDecision(capture = true)
		if (!preferences.includeSensitive && candidate.category in SENSITIVE_CATEGORIES) {
			return excluded(NotificationCaptureExclusion.SENSITIVE)
		}
		if (!preferences.includeOngoing && candidate.ongoing) return excluded(NotificationCaptureExclusion.ONGOING)
		if (!preferences.includeSystem && candidate.systemSource) return excluded(NotificationCaptureExclusion.SYSTEM)
		return NotificationCaptureDecision(capture = true)
	}

	private fun excluded(reason: NotificationCaptureExclusion) =
		NotificationCaptureDecision(capture = false, exclusion = reason)

	companion object {
		val SENSITIVE_CATEGORIES =
			setOf(
				Notification.CATEGORY_CALL,
				Notification.CATEGORY_EMAIL,
				Notification.CATEGORY_MESSAGE,
				Notification.CATEGORY_SOCIAL,
			)
	}
}
