package clara.app.system.notifications

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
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
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.util.UUID
import java.util.concurrent.Executors

class ClaraNotificationListenerService : NotificationListenerService() {
	private val callbackDispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
	private val scope = CoroutineScope(SupervisorJob() + callbackDispatcher)

	override fun onListenerConnected() {
		super.onListenerConnected()
		for (notification in activeNotifications.orEmpty()) {
			capture(notification, ranking(notification.key), requestedLifecycle = null)
		}
	}

	override fun onListenerDisconnected() {
		super.onListenerDisconnected()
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
		scope.cancel()
		callbackDispatcher.close()
		super.onDestroy()
	}

	private fun capture(
		sbn: StatusBarNotification,
		ranking: Ranking?,
		requestedLifecycle: String?,
	) {
		val observedAt = System.currentTimeMillis()
			scope.launch {
			MirrorDb(applicationContext).use { db ->
				db.prunePhoneNotificationRecords(observedAt)
				val existing = db.activePhoneNotificationRecord(sbn.key)
				val lifecycle = requestedLifecycle ?: if (existing?.active == true) "updated" else "posted"
				val normalized =
					runCatching {
						PhoneNotificationNormalizer.normalize(
							applicationContext,
							sbn,
							ranking,
							lifecycle,
							observedAt,
							recordId = existing?.recordId ?: UUID.randomUUID().toString(),
							postedAt = existing?.postTime ?: sbn.postTime,
						)
					}.getOrNull() ?: return@use
				db.observePhoneNotificationSource(
					normalized.packageName,
					normalized.channelId,
					normalized.appName,
					normalized.channelName,
					normalized.category,
					normalized.observedAt,
				)
				val settings = PhoneNotificationSettings(applicationContext)
				val decision =
					PhoneNotificationPolicy(packageName).decide(
						normalized.candidate,
						settings.preferences(),
						settings.appMode(normalized.packageName),
						settings.channelMode(normalized.packageName, normalized.channelId),
					)
				if (!decision.capture) return@use
				if (lifecycle == "ranking" && sameRanking(existing?.payload, normalized.payload)) return@use
				db.upsertPhoneNotificationRecord(
					normalized.id,
					normalized.notificationKey,
					normalized.packageName,
					normalized.postTime,
					normalized.payload.toString(),
					normalized.observedAt,
				)
				enqueue(db, "phone.notification.upsert", normalized.payload)
			}
		}
	}

	private fun remove(
		sbn: StatusBarNotification,
		reason: Int,
	) {
		val removedAt = System.currentTimeMillis()
			scope.launch {
			MirrorDb(applicationContext).use { db ->
				db.prunePhoneNotificationRecords(removedAt)
				val record = db.activePhoneNotificationRecord(sbn.key) ?: return@use
				if (!db.deactivatePhoneNotificationRecord(record.recordId, removedAt)) return@use
				val payload =
					buildJsonObject {
						put("id", record.recordId)
						put("removedAt", removedAt)
						put("reason", reason)
						put("reasonName", removalReasonName(reason))
					}
				enqueue(db, "phone.notification.remove", payload)
			}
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
}
