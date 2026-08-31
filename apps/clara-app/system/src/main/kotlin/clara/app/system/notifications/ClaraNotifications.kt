package clara.app.system.notifications

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import clara.app.system.R
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.security.MessageDigest

data class RemoteNotification(
	val id: Long,
	val kind: String,
	val title: String,
	val body: String,
	val destination: String,
	val entityId: String?,
	val silent: Boolean,
	val expiresAt: Long,
)

data class NotificationVisibility(
	val appVisible: Boolean = false,
	val destination: String? = null,
	val entityId: String? = null,
)

object ClaraNotifications {
	const val CHANNEL_MESSAGES = "clara_messages"
	const val CHANNEL_REMINDERS = "clara_reminders"
	const val CHANNEL_AUTOMATIONS = "clara_automations"
	const val CHANNEL_PROBLEMS = "clara_problems"
	const val EXTRA_DESTINATION = "clara.destination"
	const val EXTRA_ENTITY_ID = "clara.entity_id"
	const val ACTION_INLINE_REPLY = "clara.app.action.INLINE_REPLY"
	const val EXTRA_NOTIFICATION_ID = "clara.notification_id"
	const val EXTRA_NOTIFICATION_KIND = "clara.notification_kind"
	const val EXTRA_SESSION_ID = "clara.session_id"
	const val REMOTE_INPUT_REPLY = "clara.reply"

	@Volatile
	var visibility = NotificationVisibility()

	fun createChannels(context: Context) {
		val manager = context.getSystemService(NotificationManager::class.java)
		manager.createNotificationChannels(
			listOf(
				NotificationChannel(CHANNEL_MESSAGES, "Messages", NotificationManager.IMPORTANCE_DEFAULT).apply {
					description = "Finished replies and proactive messages from Clara"
				},
				NotificationChannel(CHANNEL_REMINDERS, "Reminders", NotificationManager.IMPORTANCE_HIGH).apply {
					description = "Todo and calendar reminders you requested"
				},
				NotificationChannel(CHANNEL_AUTOMATIONS, "Automations", NotificationManager.IMPORTANCE_DEFAULT).apply {
					description = "Notices from automations you authorized"
				},
				NotificationChannel(CHANNEL_PROBLEMS, "Problems", NotificationManager.IMPORTANCE_HIGH).apply {
					description = "Problems that require your attention"
				},
			),
		)
	}

	fun canPost(context: Context): Boolean =
		ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED &&
			NotificationManagerCompat.from(context).areNotificationsEnabled()

	@SuppressLint("MissingPermission") // canPost() verifies POST_NOTIFICATIONS immediately before dispatch.
	fun postProblem(
		context: Context,
		key: String,
		title: String,
		body: String,
		destination: String = "CONNECT",
	) {
		createChannels(context)
		if (!canPost(context)) return
		val notificationId = stableLocalNotificationId("problem:$key")
		val publicVersion =
			NotificationCompat
				.Builder(context, CHANNEL_PROBLEMS)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara needs attention")
				.build()
		val notification =
			NotificationCompat
				.Builder(context, CHANNEL_PROBLEMS)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle(title)
				.setContentText(body)
				.setStyle(NotificationCompat.BigTextStyle().bigText(body))
				.setContentIntent(launchIntent(context, destination, null, notificationId.toLong()))
				.setAutoCancel(true)
				.setOnlyAlertOnce(true)
				.setCategory(NotificationCompat.CATEGORY_ERROR)
				.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
				.setPublicVersion(publicVersion)
				.build()
		NotificationManagerCompat.from(context).notify(problemTag(key), notificationId, notification)
	}

	fun cancelProblem(context: Context, key: String) {
		NotificationManagerCompat.from(context).cancel(problemTag(key), stableLocalNotificationId("problem:$key"))
	}

	@SuppressLint("MissingPermission") // canPost() verifies POST_NOTIFICATIONS immediately before dispatch.
	fun postLocalAutomation(
		context: Context,
		runId: String,
		title: String,
		body: String,
		destination: String = "AUTOMATIONS",
	): Int {
		createChannels(context)
		check(canPost(context)) { "Clara notifications are disabled on this phone." }
		val notificationId = stableLocalNotificationId("automation:$runId")
		val publicVersion =
			NotificationCompat
				.Builder(context, CHANNEL_AUTOMATIONS)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara automation")
				.build()
		val notification =
			NotificationCompat
				.Builder(context, CHANNEL_AUTOMATIONS)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle(title)
				.setContentText(plainNotificationText(body))
				.setStyle(NotificationCompat.BigTextStyle().bigText(plainNotificationText(body)))
				.setContentIntent(launchIntent(context, destination, runId, notificationId.toLong()))
				.setAutoCancel(true)
				.setOnlyAlertOnce(true)
				.setCategory(NotificationCompat.CATEGORY_REMINDER)
				.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
				.setPublicVersion(publicVersion)
				.build()
		NotificationManagerCompat.from(context).notify("clara:automation:$runId", notificationId, notification)
		return notificationId
	}

	/** Reconcile durable Core rows after a verified sync. Safe to call repeatedly and after process death. */
	fun reconcile(
		context: Context,
		db: MirrorDb,
		now: Long = System.currentTimeMillis(),
	): Int {
		createChannels(context)
		if (!canPost(context)) return 0
		var handled = 0
		val notifications = parseRemoteNotifications(db.rows("notifications").values, now)
		for (item in notifications) {
			if (!db.wasNotificationPosted(item.id)) {
				if (!shouldSuppress(item, visibility)) post(context, item)
				db.markNotificationPosted(item.id, now)
				handled += 1
			}
		}
		for (batch in notificationAckBatches(notifications.map(RemoteNotification::id))) {
			val payload = buildJsonObject {
				put("ids", buildJsonArray { batch.ids.forEach { add(JsonPrimitive(it)) } })
			}
			if (db.enqueueOutbox("notification.ack", payload, batch.idemKey)) {
				batch.ids.forEach(db::markNotificationAckQueued)
			}
		}
		return handled
	}

	@SuppressLint("MissingPermission") // reconcile() verifies POST_NOTIFICATIONS immediately before dispatch.
	private fun post(context: Context, item: RemoteNotification) {
		val contentIntent = launchIntent(context, item.destination, item.entityId, item.id)
		val channel = if (item.kind == "problem") CHANNEL_PROBLEMS else CHANNEL_MESSAGES
		val publicVersion =
			NotificationCompat
				.Builder(context, channel)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara")
				.setContentText(if (item.kind == "problem") "Clara needs attention" else "Clara has a message")
				.build()
		val builder =
			NotificationCompat
				.Builder(context, channel)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle(item.title)
				.setContentText(plainNotificationText(item.body))
				.setStyle(NotificationCompat.BigTextStyle().bigText(plainNotificationText(item.body)))
				.setContentIntent(contentIntent)
				.setAutoCancel(true)
				.setOnlyAlertOnce(true)
				.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
				.setPublicVersion(publicVersion)
				.setCategory(if (item.kind == "problem") NotificationCompat.CATEGORY_ERROR else NotificationCompat.CATEGORY_MESSAGE)
				.setGroup("clara:${item.destination}:${item.entityId.orEmpty()}")
		if (item.silent) builder.setSilent(true)
		if (item.destination == "CHAT" && !item.entityId.isNullOrBlank()) builder.addAction(replyAction(context, item))
		NotificationManagerCompat.from(context).notify(notificationTag(item), stableNotificationId(item.id), builder.build())
	}

	private fun launchIntent(
		context: Context,
		destination: String,
		entityId: String?,
		id: Long,
	): PendingIntent {
		val intent =
			(context.packageManager.getLaunchIntentForPackage(context.packageName)
				?: Intent(Intent.ACTION_MAIN).setPackage(context.packageName).addCategory(Intent.CATEGORY_LAUNCHER)).apply {
			flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
			putExtra(EXTRA_DESTINATION, destination)
			putExtra(EXTRA_ENTITY_ID, entityId)
		}
		return PendingIntent.getActivity(
			context,
			stableNotificationId(id),
			intent,
			PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
		)
	}

	private fun replyAction(context: Context, item: RemoteNotification): NotificationCompat.Action {
		val input = RemoteInput.Builder(REMOTE_INPUT_REPLY).setLabel("Reply to Clara").build()
		val intent =
			Intent(context, NotificationActionReceiver::class.java).apply {
				action = ACTION_INLINE_REPLY
				putExtra(EXTRA_NOTIFICATION_ID, item.id)
				putExtra(EXTRA_NOTIFICATION_KIND, item.kind)
				putExtra(EXTRA_SESSION_ID, item.entityId)
			}
		val pending =
			PendingIntent.getBroadcast(
				context,
				stableNotificationId(item.id),
				intent,
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
			)
		return NotificationCompat.Action.Builder(R.drawable.ic_stat_clara, "Reply", pending).addRemoteInput(input).build()
	}
}

internal fun parseRemoteNotifications(rows: Collection<String>, now: Long): List<RemoteNotification> =
	rows.mapNotNull { raw ->
		runCatching {
			val row = Json.parseToJsonElement(raw) as? JsonObject ?: return@runCatching null
			val id = row["id"]?.jsonPrimitive?.longOrNull ?: return@runCatching null
			val expires = row["expires_at"]?.jsonPrimitive?.longOrNull ?: Long.MAX_VALUE
			if (id <= 0 || expires <= now) return@runCatching null
			RemoteNotification(
				id = id,
				kind = row["kind"]?.jsonPrimitive?.content ?: "chat",
				title = row["title"]?.jsonPrimitive?.content?.trim().orEmpty().ifBlank { "Clara" },
				body = row["body"]?.jsonPrimitive?.content?.trim().orEmpty().ifBlank { return@runCatching null },
				destination = row["destination"]?.jsonPrimitive?.content ?: "CHAT",
				entityId = (row["entity_id"] as? JsonPrimitive)?.content,
				silent = row["silent"]?.jsonPrimitive?.booleanOrNull == true,
				expiresAt = expires,
			)
		}.getOrNull()
	}.sortedBy(RemoteNotification::id)

internal data class NotificationAckBatch(
	val ids: List<Long>,
	val idemKey: String,
)

/** Core accepts up to 200 receipt ids; one stable batch avoids serial network round trips after a catch-up. */
internal fun notificationAckBatches(ids: Collection<Long>): List<NotificationAckBatch> =
	ids
		.asSequence()
		.filter { it > 0 }
		.distinct()
		.sorted()
		.chunked(MAX_NOTIFICATION_ACK_IDS)
		.map { batch ->
			val canonical = batch.joinToString(",")
			val digest =
				MessageDigest
					.getInstance("SHA-256")
					.digest(canonical.toByteArray(Charsets.UTF_8))
					.joinToString("") { "%02x".format(it) }
			NotificationAckBatch(
				batch,
				NOTIFICATION_ACK_IDEM_PREFIX + digest.take(PIPE_IDEMPOTENCY_KEY_MAX_LENGTH - NOTIFICATION_ACK_IDEM_PREFIX.length),
			)
		}
		.toList()

internal fun shouldSuppress(item: RemoteNotification, visibility: NotificationVisibility): Boolean =
	visibility.appVisible

internal fun plainNotificationText(markdown: String): String =
	markdown
		.replace(Regex("```[a-zA-Z0-9_-]*\\n?"), "")
		.replace("```", "")
		.replace(Regex("""!\[([^]]*)]\([^)]+\)"""), "$1")
		.replace(Regex("""\[([^]]+)]\([^)]+\)"""), "$1")
		.replace(Regex("(?m)^#{1,6}\\s+"), "")
		.replace(Regex("[*_~`]"), "")
		.replace(Regex("\\s+"), " ")
		.trim()

internal fun stableNotificationId(id: Long): Int = ((id xor (id ushr 32)) and 0x7fff_ffff).toInt().coerceAtLeast(2)

internal fun stableLocalNotificationId(key: String): Int = (key.hashCode() and 0x7fff_ffff).coerceAtLeast(2)

private fun problemTag(key: String): String = "clara:problem:$key"

internal fun notificationTag(item: RemoteNotification): String = "clara:${item.kind}:${item.id}"

private const val MAX_NOTIFICATION_ACK_IDS = 200
private const val PIPE_IDEMPOTENCY_KEY_MAX_LENGTH = 64
private const val NOTIFICATION_ACK_IDEM_PREFIX = "notification-ack-batch-"
