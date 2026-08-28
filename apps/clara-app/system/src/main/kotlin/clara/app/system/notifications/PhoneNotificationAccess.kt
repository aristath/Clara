package clara.app.system.notifications

import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.provider.Settings
import clara.app.system.sync.MirrorDb
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID

class PhoneNotificationAccess(
	context: Context,
) {
	private val appContext = context.applicationContext
	private val component = ComponentName(appContext, ClaraNotificationListenerService::class.java)
	private val settings = PhoneNotificationSettings(appContext)

	fun listenerGranted(): Boolean =
		appContext
			.getSystemService(NotificationManager::class.java)
			?.isNotificationListenerAccessGranted(component) == true

	fun capturePreferences(): NotificationCapturePreferences = settings.preferences()

	fun sources(): List<MirrorDb.PhoneNotificationSource> = MirrorDb(appContext).use(MirrorDb::phoneNotificationSources)

	fun preview(): List<PhoneNotificationPreview> = ClaraNotificationListenerService.preview()

	fun status(): PhoneNotificationStatus {
		val stats = MirrorDb(appContext).use(MirrorDb::phoneNotificationStats)
		return PhoneNotificationStatus(
			retained = stats.retained,
			active = stats.active,
			pending = stats.pending,
			failed = stats.failed,
			lastCollectedAt = stats.lastCollectedAt,
			lastSyncedAt = settings.lastSyncedAt(),
		)
	}

	fun detailSettingsIntent(): Intent =
		Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
			.putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, component)
			.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

	fun setEnabled(value: Boolean) = settings.setEnabled(value)

	fun setIncludeSensitive(value: Boolean) = settings.setIncludeSensitive(value)

	fun setIncludeOngoing(value: Boolean) = settings.setIncludeOngoing(value)

	fun setIncludeSystem(value: Boolean) = settings.setIncludeSystem(value)

	fun setRetentionDays(days: Int): Boolean {
		val bounded = days.coerceIn(1, PhoneNotificationSettings.MAX_RETENTION_DAYS)
		if (!enqueue("phone.notification.configure", buildJsonObject { put("retentionDays", bounded) })) return false
		if (!settings.setRetentionDays(bounded)) return false
		MirrorDb(appContext).use { db ->
			db.prunePhoneNotificationRecords(retentionMs = bounded * DAY_MS)
		}
		return true
	}

	fun retryFailed(): Int {
		val retried = MirrorDb(appContext).use(MirrorDb::retryFailedPhoneNotificationOutbox)
		if (retried > 0) wake()
		return retried
	}

	fun deleteHistory(): Boolean {
		val queued =
			MirrorDb(appContext).use { db ->
				db.clearPhoneNotificationHistoryAndEnqueuePurge("phone-${UUID.randomUUID()}")
			}
		if (queued) wake()
		return queued
	}

	fun appMode(packageName: String): NotificationCaptureMode = settings.appMode(packageName)

	fun channelMode(
		packageName: String,
		channelId: String,
	): NotificationCaptureMode = settings.channelMode(packageName, channelId)

	fun setAppMode(
		packageName: String,
		mode: NotificationCaptureMode,
	) = settings.setAppMode(packageName, mode)

	fun setChannelMode(
		packageName: String,
		channelId: String,
		mode: NotificationCaptureMode,
	) = settings.setChannelMode(packageName, channelId, mode)

	private fun enqueue(op: String, payload: kotlinx.serialization.json.JsonObject): Boolean {
		val key = "phone-${UUID.randomUUID()}"
		val live = DataSyncService.INSTANCE
		val queued = live?.enqueueWrite(op, payload, key) ?: MirrorDb(appContext).use { it.enqueueOutbox(op, payload, key) }
		if (queued) wake()
		return queued
	}

	private fun wake() {
		DataSyncService.INSTANCE?.nudgeWrites() ?: ClaraBackgroundSync.enqueueCatchUp(appContext)
	}

	private companion object {
		const val DAY_MS = 24L * 60 * 60 * 1_000
	}
}
