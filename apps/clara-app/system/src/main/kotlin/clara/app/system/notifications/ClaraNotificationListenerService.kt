package clara.app.system.notifications

import android.app.Notification
import android.app.RemoteInput
import android.content.Intent
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import clara.app.system.automation.PhoneAutomationEventFactory
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.UUID
import java.util.concurrent.Executors

class ClaraNotificationListenerService : NotificationListenerService() {
	private val callbackDispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
	private val scope = CoroutineScope(SupervisorJob() + callbackDispatcher)

	override fun onListenerConnected() {
		super.onListenerConnected()
		INSTANCE = this
		for (notification in activeNotifications.orEmpty()) {
			capture(notification, ranking(notification.key), requestedLifecycle = null)
		}
	}

	override fun onListenerDisconnected() {
		super.onListenerDisconnected()
		if (INSTANCE == this) INSTANCE = null
		requestRebind(android.content.ComponentName(this, ClaraNotificationListenerService::class.java))
	}

	override fun onNotificationPosted(
		sbn: StatusBarNotification,
		rankingMap: RankingMap,
	) {
		capture(sbn, ranking(rankingMap, sbn.key), requestedLifecycle = null)
	}

	override fun onNotificationRemoved(
		sbn: StatusBarNotification,
		rankingMap: RankingMap,
		reason: Int,
	) {
		remove(sbn, reason)
	}

	override fun onNotificationRankingUpdate(rankingMap: RankingMap) {
		for (notification in activeNotifications.orEmpty()) {
			capture(notification, ranking(rankingMap, notification.key), requestedLifecycle = "ranking")
		}
	}

	override fun onDestroy() {
		if (INSTANCE == this) INSTANCE = null
		scope.cancel()
		callbackDispatcher.close()
		super.onDestroy()
	}

	private fun executeAction(command: PhoneNotificationCommand): PhoneNotificationActionResult {
		if (!PhoneNotificationSettings(this).preferences().enabled) {
			return PhoneNotificationActionResult("failed", "Notification awareness is off.")
		}
		val record = MirrorDb(this).use { it.activePhoneNotificationRecordById(command.notificationId) }
			?: return PhoneNotificationActionResult("failed", "The notification is no longer available.")
		val sbn = activeNotifications.orEmpty().firstOrNull { it.key == record.notificationKey && it.postTime == record.postTime }
			?: return PhoneNotificationActionResult("failed", "The notification is no longer available.")
		val notification = visibleNotificationForActions(sbn.notification)
			?: return PhoneNotificationActionResult("failed", "The notification content is private.")
		return runCatching {
			when (command.action) {
				"open" -> notification.contentIntent?.send() ?: error("This notification cannot be opened.")
				"dismiss" -> {
					if (!sbn.isClearable) error("This notification cannot be dismissed.")
					cancelNotification(sbn.key)
				}
				"snooze" -> {
					val duration = command.snoozeMs?.takeIf { it in 60_000..7L * 24 * 60 * 60_000 }
						?: error("The snooze duration is invalid.")
					snoozeNotification(sbn.key, duration)
				}
				"invoke" -> invokeAction(notification, command)
				else -> error("The requested action is invalid.")
			}
			PhoneNotificationActionResult("executed")
		}.getOrElse { PhoneNotificationActionResult("failed", it.message ?: "The Android action failed.") }
	}

	private fun invokeAction(
		notification: Notification,
		command: PhoneNotificationCommand,
	) {
		val index = command.actionId?.toIntOrNull() ?: error("The notification action is invalid.")
		val action = notification.actions?.getOrNull(index) ?: error("The notification action is no longer available.")
		val fillIn = Intent()
		val inputs = action.remoteInputs.orEmpty().filter { it.allowFreeFormInput }
		if (inputs.isNotEmpty()) {
			val text = command.inputText?.takeIf(String::isNotBlank) ?: error("A reply is required for this action.")
			val results = Bundle().apply { for (input in inputs) putCharSequence(input.resultKey, text) }
			RemoteInput.addResultsToIntent(inputs.toTypedArray(), fillIn, results)
		} else if (command.inputText != null) {
			error("This notification action does not accept a reply.")
		}
		action.actionIntent.send(this, 0, fillIn)
	}

	private fun capture(
		sbn: StatusBarNotification,
		ranking: Ranking?,
		requestedLifecycle: String?,
	) {
		val observedAt = System.currentTimeMillis()
		scope.launch {
			runCatching {
				val settings = PhoneNotificationSettings(applicationContext)
				val preferences = settings.preferences()
				if (!preferences.enabled) return@runCatching
				MirrorDb(applicationContext).use { db ->
					db.prunePhoneNotificationRecords(observedAt, retentionMs(preferences.retentionDays))
					val existing = db.activePhoneNotificationRecord(sbn.key)
					val lifecycle = requestedLifecycle ?: if (existing?.active == true) "updated" else "posted"
					val postedAt =
						existing?.payload?.let { payload ->
							runCatching {
								Json.parseToJsonElement(payload).jsonObject["postedAt"]?.jsonPrimitive?.longOrNull
							}.getOrNull()
						} ?: sbn.postTime
					val normalized =
						PhoneNotificationNormalizer.normalize(
							applicationContext,
							sbn,
							ranking,
							lifecycle,
							observedAt,
							recordId = existing?.recordId ?: UUID.randomUUID().toString(),
							postedAt = postedAt,
						)
					val decision =
						PhoneNotificationPolicy(packageName).decide(
							normalized.candidate,
							preferences,
							settings.appMode(normalized.packageName),
							settings.channelMode(normalized.packageName, normalized.channelId),
						)
					if (
						decision.exclusion != NotificationCaptureExclusion.CLARA &&
						decision.exclusion != NotificationCaptureExclusion.GROUP_SUMMARY
					) {
						db.observePhoneNotificationSource(
							normalized.packageName,
							normalized.channelId,
							normalized.appName,
							normalized.channelName,
							normalized.category,
							normalized.observedAt,
						)
					}
					if (!decision.capture) return@use
					if (lifecycle == "ranking" && sameRanking(existing?.payload, normalized.payload)) return@use
					db.upsertPhoneNotificationRecord(
						normalized.id,
						normalized.notificationKey,
						normalized.packageName,
						sbn.postTime,
						normalized.payload.toString(),
						normalized.observedAt,
					)
					db.enqueueAutomationEvent(
						PhoneAutomationEventFactory.notification(
							normalized.payload,
							lifecycle,
							sbn.postTime,
							normalized.observedAt,
							preferences.retentionDays,
						),
					)
					enqueue(db, "phone.notification.upsert", normalized.payload)
				}
			}.onFailure { Log.w(TAG, "notification capture failed", it) }
		}
	}

	private fun remove(
		sbn: StatusBarNotification,
		reason: Int,
	) {
		val removedAt = System.currentTimeMillis()
		scope.launch {
			runCatching {
				val preferences = PhoneNotificationSettings(applicationContext).preferences()
				if (!preferences.enabled) return@runCatching
				MirrorDb(applicationContext).use { db ->
					db.prunePhoneNotificationRecords(
						removedAt,
						retentionMs(preferences.retentionDays),
					)
					val record = db.activePhoneNotificationRecord(sbn.key) ?: return@use
					if (!db.deactivatePhoneNotificationRecord(record.recordId, removedAt)) return@use
					val reasonName = removalReasonName(reason)
					val payload =
						buildJsonObject {
							put("id", record.recordId)
							put("removedAt", removedAt)
							put("reason", reason)
							put("reasonName", reasonName)
						}
					val retained = Json.parseToJsonElement(record.payload).jsonObject
					db.enqueueAutomationEvent(
						PhoneAutomationEventFactory.notificationRemoved(retained, removedAt, reasonName, preferences.retentionDays),
					)
					enqueue(db, "phone.notification.remove", payload)
				}
			}.onFailure { Log.w(TAG, "notification removal capture failed", it) }
		}
	}

	private fun enqueue(
		db: MirrorDb,
		op: String,
		payload: JsonObject,
	) {
		val key = UUID.randomUUID().toString()
		val live = DataSyncService.INSTANCE
		val queued = live?.enqueueWrite(op, payload, key) ?: db.enqueueOutbox(op, payload, key)
		if (queued && live == null) ClaraBackgroundSync.enqueueCatchUp(applicationContext)
	}

	private fun ranking(key: String): Ranking? = ranking(currentRanking, key)

	private fun ranking(
		map: RankingMap?,
		key: String,
	): Ranking? {
		if (map == null) return null
		val value = Ranking()
		return value.takeIf { map.getRanking(key, it) }
	}

	companion object {
		private const val TAG = "ClaraNotificationListener"
		@Volatile
		private var INSTANCE: ClaraNotificationListenerService? = null

		fun execute(command: PhoneNotificationCommand): PhoneNotificationActionResult =
			INSTANCE?.executeAction(command)
				?: PhoneNotificationActionResult("failed", "Android notification access is not connected.")

		fun preview(limit: Int = 3): List<PhoneNotificationPreview> = INSTANCE?.previewNotifications(limit).orEmpty()

		private fun retentionMs(days: Int): Long = days.coerceIn(1, PhoneNotificationSettings.MAX_RETENTION_DAYS) * 24L * 60 * 60 * 1_000

		private fun visibleNotificationForActions(notification: Notification): Notification? =
			when {
				notification.visibility == Notification.VISIBILITY_SECRET -> null
				notification.visibility == Notification.VISIBILITY_PRIVATE && notification.publicVersion != null ->
					notification.publicVersion
				else -> notification
			}

		private fun sameRanking(
			storedPayload: String?,
			incoming: JsonObject,
		): Boolean {
			if (storedPayload == null) return false
			val stored = runCatching { Json.parseToJsonElement(storedPayload).jsonObject }.getOrNull() ?: return false
			return stored["ranking"] == incoming["ranking"]
		}

		internal fun removalReasonName(reason: Int): String =
			when (reason) {
				1 -> "click"
				2 -> "cancel"
				3 -> "cancel_all"
				4 -> "error"
				5 -> "package_changed"
				6 -> "user_stopped"
				7 -> "package_banned"
				8 -> "app_cancel"
				9 -> "app_cancel_all"
				10 -> "listener_cancel"
				11 -> "listener_cancel_all"
				12 -> "group_summary_canceled"
				13 -> "group_optimization"
				14 -> "package_suspended"
				15 -> "profile_turned_off"
				16 -> "unautobundled"
				17 -> "channel_banned"
				18 -> "snoozed"
				19 -> "timeout"
				20 -> "channel_removed"
				21 -> "clear_data"
				22 -> "assistant_cancel"
				23 -> "lockdown"
				else -> "unknown"
			}
	}

	private fun previewNotifications(limit: Int): List<PhoneNotificationPreview> {
		if (limit <= 0) return emptyList()
		val safePreferences = NotificationCapturePreferences(enabled = true)
		val policy = PhoneNotificationPolicy(packageName)
		return activeNotifications.orEmpty()
			.sortedByDescending(StatusBarNotification::getPostTime)
			.mapNotNull { sbn ->
				val normalized = PhoneNotificationNormalizer.normalize(applicationContext, sbn, ranking(sbn.key), "preview")
				if (!policy.decide(normalized.candidate, safePreferences).capture) return@mapNotNull null
				val title = normalized.payload["title"]?.jsonPrimitive?.contentOrNull
				val text = normalized.payload["text"]?.jsonPrimitive?.contentOrNull
				if (title.isNullOrBlank() && text.isNullOrBlank()) return@mapNotNull null
				PhoneNotificationPreview(normalized.appName, title, text)
			}
			.take(limit)
	}
}
