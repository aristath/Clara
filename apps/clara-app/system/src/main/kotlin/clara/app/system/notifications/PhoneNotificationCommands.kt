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
import androidx.core.content.ContextCompat
import clara.app.system.R
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

data class PhoneNotificationCommand(
	val id: String,
	val notificationId: String,
	val action: String,
	val actionId: String?,
	val inputText: String?,
	val snoozeMs: Long?,
	val appName: String,
	val packageName: String,
	val title: String?,
	val actionTitle: String?,
	val requestedBy: String,
	val confirmationPolicy: String,
	val createdAt: Long,
	val expiresAt: Long,
)

data class PhoneNotificationActionResult(
	val status: String,
	val message: String? = null,
)

object PhoneNotificationCommands {
	const val ACTION_APPROVE = "clara.app.action.APPROVE_PHONE_NOTIFICATION_COMMAND"
	const val ACTION_DENY = "clara.app.action.DENY_PHONE_NOTIFICATION_COMMAND"
	const val EXTRA_COMMAND_ID = "clara.phone_notification_command_id"
	private const val CHANNEL = "clara_phone_actions"
	private const val TAG_PREFIX = "clara:phone-command:"

	fun reconcile(
		context: Context,
		db: MirrorDb,
		now: Long = System.currentTimeMillis(),
	): Int {
		createChannel(context)
		val commands = parsePhoneNotificationCommands(db.rows("phoneCommands").values)
		val byId = commands.associateBy(PhoneNotificationCommand::id)
		val deliveries = db.phoneNotificationCommandDeliveries().toMutableMap()
		val activeTags = context.getSystemService(NotificationManager::class.java).activeNotifications.mapNotNull { it.tag }.toSet()
		var changed = 0

		for ((id, delivery) in deliveries.toMap()) {
			when {
				id !in byId -> {
					cancel(context, id, delivery.notificationId)
					db.removePhoneNotificationCommandDelivery(id)
					deliveries.remove(id)
					changed += 1
				}
				delivery.status == "processing" -> {
					report(
						context,
						db,
						id,
						PhoneNotificationActionResult("failed", "Confirmation was interrupted; the action was not repeated."),
					)
					cancel(context, id, delivery.notificationId)
					changed += 1
				}
				delivery.status == "awaiting" && TAG_PREFIX + id !in activeTags -> {
					db.removePhoneNotificationCommandDelivery(id)
					deliveries.remove(id)
					changed += 1
				}
			}
		}

		for (command in commands) {
			if (command.id in deliveries) continue
			if (command.expiresAt <= now) {
				report(context, db, command.id, PhoneNotificationActionResult("expired"))
				changed += 1
				continue
			}
			val unavailable =
				phoneNotificationConfirmationUnavailableMessage(
					awarenessEnabled = PhoneNotificationSettings(context).preferences().enabled,
					notificationsAvailable = canPost(context),
				)
			if (unavailable != null) {
				report(context, db, command.id, PhoneNotificationActionResult("failed", unavailable))
				changed += 1
				continue
			}
			val notificationId = stableLocalNotificationId("phone-command:${command.id}")
			postConfirmation(context, command, notificationId)
			db.markPhoneNotificationCommandAwaiting(command.id, notificationId, now)
			changed += 1
		}
		return changed
	}

	fun handleDecision(
		context: Context,
		commandId: String,
		approved: Boolean,
	) {
		val appContext = context.applicationContext
		MirrorDb(appContext).use { db ->
			val command =
				parsePhoneNotificationCommands(db.rows("phoneCommands").values)
					.firstOrNull { it.id == commandId } ?: return@use
			val delivery = db.phoneNotificationCommandDeliveries()[commandId] ?: return@use
			if (!db.claimPhoneNotificationCommand(commandId)) return@use
			cancel(appContext, commandId, delivery.notificationId)
			val result =
				when {
					command.expiresAt <= System.currentTimeMillis() -> PhoneNotificationActionResult("expired")
					!approved -> PhoneNotificationActionResult("denied")
					!PhoneNotificationSettings(appContext).preferences().enabled ->
						PhoneNotificationActionResult("failed", "Notification awareness is off.")
					else -> ClaraNotificationListenerService.execute(command)
				}
			report(appContext, db, commandId, result)
		}
	}

	private fun report(
		context: Context,
		db: MirrorDb,
		commandId: String,
		result: PhoneNotificationActionResult,
	) {
		val payload =
			buildJsonObject {
				put("id", commandId)
				put("status", result.status)
				result.message?.let { put("message", it.take(2_000)) }
			}
		val idemKey = "phone-command-result-$commandId"
		val live = DataSyncService.INSTANCE
		val queued = live?.enqueueWrite("phone.notification.command.result", payload, idemKey) ?: db.enqueueOutbox(
			"phone.notification.command.result",
			payload,
			idemKey,
		)
		if (queued || db.outboxItem(idemKey) != null) {
			db.markPhoneNotificationCommandReported(commandId, stableLocalNotificationId("phone-command:$commandId"))
		}
		if (queued && live == null) ClaraBackgroundSync.enqueueCatchUp(context)
	}

	private fun canPost(context: Context): Boolean {
		val channel = context.getSystemService(NotificationManager::class.java).getNotificationChannel(CHANNEL)
		return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED &&
			NotificationManagerCompat.from(context).areNotificationsEnabled() &&
			channel?.importance != NotificationManager.IMPORTANCE_NONE
	}

	private fun createChannel(context: Context) {
		context.getSystemService(NotificationManager::class.java).createNotificationChannel(
			NotificationChannel(CHANNEL, "Confirm actions", NotificationManager.IMPORTANCE_HIGH).apply {
				description = "Actions Clara has asked to perform on another app's notification"
			},
		)
	}

	@SuppressLint("MissingPermission")
	private fun postConfirmation(
		context: Context,
		command: PhoneNotificationCommand,
		notificationId: Int,
	) {
		val actionName =
			(command.actionTitle?.ifBlank { null } ?: command.action).replaceFirstChar { it.lowercase() }
		val body = listOf(command.appName, command.title).filterNotNull().filter(String::isNotBlank).joinToString(" · ")
		val publicVersion =
			NotificationCompat
				.Builder(context, CHANNEL)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara needs confirmation")
				.setContentText("Unlock to review an action")
				.build()
		val notification =
			NotificationCompat
				.Builder(context, CHANNEL)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara wants to $actionName")
				.setContentText(body.ifBlank { command.packageName })
				.setStyle(NotificationCompat.BigTextStyle().bigText(body.ifBlank { command.packageName }))
				.setOnlyAlertOnce(true)
				.setAutoCancel(false)
				.setOngoing(true)
				.setCategory(NotificationCompat.CATEGORY_RECOMMENDATION)
				.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
				.setPublicVersion(publicVersion)
				.addAction(decisionAction(context, command.id, approved = false))
				.addAction(decisionAction(context, command.id, approved = true))
				.build()
		NotificationManagerCompat.from(context).notify(TAG_PREFIX + command.id, notificationId, notification)
	}

	private fun decisionAction(
		context: Context,
		commandId: String,
		approved: Boolean,
	): NotificationCompat.Action {
		val intent =
			Intent(context, NotificationActionReceiver::class.java).apply {
				action = if (approved) ACTION_APPROVE else ACTION_DENY
				putExtra(EXTRA_COMMAND_ID, commandId)
			}
		val requestCode = stableLocalNotificationId("phone-command:$commandId:$approved")
		val pending =
			PendingIntent.getBroadcast(
				context,
				requestCode,
				intent,
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
			)
		return NotificationCompat.Action.Builder(R.drawable.ic_stat_clara, if (approved) "Allow" else "Deny", pending)
			.setAuthenticationRequired(true)
			.build()
	}

	private fun cancel(
		context: Context,
		commandId: String,
		notificationId: Int,
	) {
		NotificationManagerCompat.from(context).cancel(TAG_PREFIX + commandId, notificationId)
	}
}

internal fun phoneNotificationConfirmationUnavailableMessage(
	awarenessEnabled: Boolean,
	notificationsAvailable: Boolean,
): String? =
	when {
		!awarenessEnabled -> "Notification awareness is off, so confirmation could not be shown."
		!notificationsAvailable -> "Clara notifications are disabled, so confirmation could not be shown."
		else -> null
	}

internal fun parsePhoneNotificationCommands(rows: Collection<String>): List<PhoneNotificationCommand> =
	rows.mapNotNull { raw ->
		runCatching {
			val row = Json.parseToJsonElement(raw) as? JsonObject ?: return@runCatching null
			val id = row.string("id") ?: return@runCatching null
			val notificationId = row.string("notification_id") ?: return@runCatching null
			val action = row.string("action")?.takeIf { it in setOf("open", "dismiss", "snooze", "invoke") }
				?: return@runCatching null
			val expiresAt = row["expires_at"]?.jsonPrimitive?.longOrNull ?: return@runCatching null
			val requestedBy = row.requestedBy() ?: return@runCatching null
			val confirmationPolicy = row.string("confirmation_policy") ?: "always"
			if (confirmationPolicy != "always") return@runCatching null
			PhoneNotificationCommand(
				id = id,
				notificationId = notificationId,
				action = action,
				actionId = row.string("action_id"),
				inputText = row.string("input_text"),
				snoozeMs = row["snooze_ms"]?.jsonPrimitive?.longOrNull,
				appName = row.string("app_name")?.take(200).orEmpty().ifBlank { "Android app" },
				packageName = row.string("package_name")?.take(200).orEmpty(),
				title = row.string("title")?.take(500),
				actionTitle = row.string("action_title")?.take(200),
				requestedBy = requestedBy,
				confirmationPolicy = confirmationPolicy,
				createdAt = row["created_at"]?.jsonPrimitive?.longOrNull ?: 0,
				expiresAt = expiresAt,
			)
		}.getOrNull()
	}.sortedWith(compareBy(PhoneNotificationCommand::createdAt, PhoneNotificationCommand::id))

private fun JsonObject.string(key: String): String? {
	val primitive = this[key] as? JsonPrimitive ?: return null
	if (!primitive.isString) return null
	return primitive.content.trim().takeIf(String::isNotEmpty)
}

private fun JsonObject.requestedBy(): String? =
	if ("requested_by" !in this) {
		"clara"
	} else {
		string("requested_by")?.takeIf { it.length <= 200 }
	}
