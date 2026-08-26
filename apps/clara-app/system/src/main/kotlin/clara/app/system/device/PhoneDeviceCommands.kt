package clara.app.system.device

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import clara.app.system.R
import clara.app.system.notifications.NotificationActionReceiver
import clara.app.system.notifications.stableLocalNotificationId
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

data class PhoneDeviceCommand(
	val id: String,
	val kind: String,
	val recipient: String?,
	val body: String?,
	val phoneNumber: String?,
	val requestedBy: String,
	val confirmationPolicy: String,
	val createdAt: Long,
	val expiresAt: Long,
)

data class PhoneDeviceCommandResult(
	val status: String,
	val message: String? = null,
)

object PhoneDeviceCommands {
	const val ACTION_DENY = "clara.app.action.DENY_PHONE_DEVICE_COMMAND"
	const val ACTION_APPROVE = "clara.app.action.APPROVE_PHONE_DEVICE_COMMAND"
	const val EXTRA_COMMAND_ID = "clara.phone_device_command_id"
	private const val CHANNEL = "clara_device_actions"
	private const val TAG_PREFIX = "clara:device-command:"

	fun reconcile(
		context: Context,
		db: MirrorDb,
		now: Long = System.currentTimeMillis(),
	): Int {
		createChannel(context)
		val commands = parsePhoneDeviceCommands(db.rows("deviceCommands").values)
		val byId = commands.associateBy(PhoneDeviceCommand::id)
		val deliveries = db.phoneDeviceCommandDeliveries().toMutableMap()
		val manager = context.getSystemService(NotificationManager::class.java)
		val activeTags = manager.activeNotifications.mapNotNull { it.tag }.toSet()
		var changed = 0

		for ((id, delivery) in deliveries.toMap()) {
			when {
				id !in byId -> {
					cancel(context, id, delivery.notificationId)
					db.removePhoneDeviceCommandDelivery(id)
					deliveries.remove(id)
					changed += 1
				}
				delivery.status == "processing" -> {
					report(
						context,
						db,
						id,
						PhoneDeviceCommandResult("failed", "Confirmation was interrupted; the action was not repeated."),
					)
					cancel(context, id, delivery.notificationId)
					changed += 1
				}
				delivery.status == "awaiting" && TAG_PREFIX + id !in activeTags -> {
					db.removePhoneDeviceCommandDelivery(id)
					deliveries.remove(id)
					changed += 1
				}
			}
		}

		for (command in commands) {
			if (command.id in deliveries) continue
			if (command.expiresAt <= now) {
				report(context, db, command.id, PhoneDeviceCommandResult("expired"))
				changed += 1
				continue
			}
			if (!canPost(context)) {
				report(
					context,
					db,
					command.id,
					PhoneDeviceCommandResult("failed", "Clara notifications are disabled, so confirmation could not be shown."),
				)
				changed += 1
				continue
			}
			val notificationId = stableLocalNotificationId("device-command:${command.id}")
			postConfirmation(context, command, notificationId)
			db.markPhoneDeviceCommandAwaiting(command.id, notificationId, now)
			changed += 1
		}
		return changed
	}

	fun deny(
		context: Context,
		commandId: String,
	) {
		val appContext = context.applicationContext
		MirrorDb(appContext).use { db ->
			val delivery = db.phoneDeviceCommandDeliveries()[commandId] ?: return@use
			val command = command(db, commandId)
			if (command == null) {
				cancel(appContext, commandId, delivery.notificationId)
				db.removePhoneDeviceCommandDelivery(commandId)
				return@use
			}
			if (!db.claimPhoneDeviceCommand(commandId)) return@use
			cancel(appContext, commandId, delivery.notificationId)
			val result =
				if (command.expiresAt <= System.currentTimeMillis()) PhoneDeviceCommandResult("expired")
				else PhoneDeviceCommandResult("denied")
			report(appContext, db, commandId, result)
		}
	}

	fun approve(
		context: Context,
		commandId: String,
	) {
		val appContext = context.applicationContext
		MirrorDb(appContext).use { db ->
			val delivery = db.phoneDeviceCommandDeliveries()[commandId] ?: return@use
			val command = command(db, commandId)
			if (command == null) {
				cancel(appContext, commandId, delivery.notificationId)
				db.removePhoneDeviceCommandDelivery(commandId)
				return@use
			}
			if (!db.claimPhoneDeviceCommand(commandId)) return@use
			cancel(appContext, commandId, delivery.notificationId)
			if (command.expiresAt <= System.currentTimeMillis()) {
				report(appContext, db, commandId, PhoneDeviceCommandResult("expired"))
				return@use
			}
			val result =
				runCatching {
					context.startActivity(destinationIntent(command))
					PhoneDeviceCommandResult(
						"executed",
						if (command.kind == "message_compose") "Messaging app opened" else "Dialer opened",
					)
				}.getOrElse { PhoneDeviceCommandResult("failed", it.message ?: "No compatible Android app is available.") }
			report(appContext, db, commandId, result)
		}
	}

	private fun command(
		db: MirrorDb,
		commandId: String,
	): PhoneDeviceCommand? =
		parsePhoneDeviceCommands(db.rows("deviceCommands").values).firstOrNull { it.id == commandId }

	private fun report(
		context: Context,
		db: MirrorDb,
		commandId: String,
		result: PhoneDeviceCommandResult,
	) {
		val payload =
			buildJsonObject {
				put("id", commandId)
				put("status", result.status)
				result.message?.let { put("message", it.take(1_000)) }
			}
		val idemKey = "device-command-result-$commandId"
		val live = DataSyncService.INSTANCE
		val queued = live?.enqueueWrite("phone.device.command.result", payload, idemKey) ?: db.enqueueOutbox(
			"phone.device.command.result",
			payload,
			idemKey,
		)
		if (queued || db.outboxItem(idemKey) != null) {
			db.markPhoneDeviceCommandReported(commandId, stableLocalNotificationId("device-command:$commandId"))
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
			NotificationChannel(CHANNEL, "Confirm phone actions", NotificationManager.IMPORTANCE_HIGH).apply {
				description = "Message and call handoffs Clara has asked the phone to prepare"
			},
		)
	}

	@SuppressLint("MissingPermission")
	private fun postConfirmation(
		context: Context,
		command: PhoneDeviceCommand,
		notificationId: Int,
	) {
		val isMessage = command.kind == "message_compose"
		val title = if (isMessage) "Compose message" else "Prepare call"
		val target = if (isMessage) command.recipient ?: "New conversation" else checkNotNull(command.phoneNumber)
		val detail = if (isMessage) command.body ?: target else target
		val publicVersion =
			NotificationCompat
				.Builder(context, CHANNEL)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara needs confirmation")
				.setContentText("Unlock to review a phone action")
				.build()
		val notification =
			NotificationCompat
				.Builder(context, CHANNEL)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle(title)
				.setContentText(target)
				.setSubText(if (isMessage) "Messaging app" else "System dialer")
				.setStyle(NotificationCompat.BigTextStyle().setBigContentTitle(title).bigText(detail))
				.setOnlyAlertOnce(true)
				.setAutoCancel(false)
				.setOngoing(true)
				.setCategory(NotificationCompat.CATEGORY_RECOMMENDATION)
				.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
				.setPublicVersion(publicVersion)
				.addAction(denyAction(context, command.id))
				.addAction(approveAction(context, command.id))
				.build()
		NotificationManagerCompat.from(context).notify(TAG_PREFIX + command.id, notificationId, notification)
	}

	private fun denyAction(
		context: Context,
		commandId: String,
	): NotificationCompat.Action {
		val intent =
			Intent(context, NotificationActionReceiver::class.java).apply {
				action = ACTION_DENY
				putExtra(EXTRA_COMMAND_ID, commandId)
			}
		val pending =
			PendingIntent.getBroadcast(
				context,
				stableLocalNotificationId("device-command:$commandId:false"),
				intent,
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
			)
		return NotificationCompat.Action.Builder(R.drawable.ic_stat_clara, "Cancel", pending).build()
	}

	private fun approveAction(
		context: Context,
		commandId: String,
	): NotificationCompat.Action {
		val intent =
			Intent(context, DeviceCommandActivity::class.java).apply {
				action = ACTION_APPROVE
				putExtra(EXTRA_COMMAND_ID, commandId)
			}
		val pending =
			PendingIntent.getActivity(
				context,
				stableLocalNotificationId("device-command:$commandId:true"),
				intent,
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
			)
		return NotificationCompat.Action.Builder(R.drawable.ic_stat_clara, "Continue", pending)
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

class DeviceCommandActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		val commandId =
			intent
				?.takeIf { it.action == PhoneDeviceCommands.ACTION_APPROVE }
				?.getStringExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID)
				?.trim()
				.orEmpty()
		if (commandId.isNotEmpty()) PhoneDeviceCommands.approve(this, commandId)
		finish()
	}
}

fun destinationIntent(command: PhoneDeviceCommand): Intent =
	when (command.kind) {
		"message_compose" ->
			Intent(Intent.ACTION_SENDTO).apply {
				data = Uri.fromParts("smsto", command.recipient.orEmpty(), null)
				command.body?.let { putExtra("sms_body", it) }
				addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			}
		"call_prepare" ->
			Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", checkNotNull(command.phoneNumber), null)).apply {
				addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			}
		else -> error("Unsupported phone device command")
	}

fun parsePhoneDeviceCommands(rows: Collection<String>): List<PhoneDeviceCommand> =
	rows.mapNotNull { raw ->
		runCatching {
			val row = Json.parseToJsonElement(raw) as? JsonObject ?: return@runCatching null
			val id = row.string("id")?.takeIf(UUID::matches) ?: return@runCatching null
			val kind = row.string("kind")?.takeIf { it in KINDS } ?: return@runCatching null
			val expiresAt = row["expires_at"]?.jsonPrimitive?.longOrNull ?: return@runCatching null
			val requestedBy = row.requestedBy() ?: return@runCatching null
			val confirmationPolicy = row.string("confirmation_policy") ?: "always"
			if (confirmationPolicy != "always") return@runCatching null
			val recipient = row.string("recipient")
			val body = row.string("body", trim = false)?.trim()?.takeIf(String::isNotEmpty)
			val phoneNumber = row.string("phone_number")
			when (kind) {
				"message_compose" -> {
					if (recipient == null && body == null) return@runCatching null
					if (recipient != null && !validPhone(recipient)) return@runCatching null
					if (body != null && body.length > MAX_BODY) return@runCatching null
				}
				"call_prepare" -> if (phoneNumber == null || !validPhone(phoneNumber)) return@runCatching null
			}
			PhoneDeviceCommand(
				id = id,
				kind = kind,
				recipient = recipient,
				body = body,
				phoneNumber = phoneNumber,
				requestedBy = requestedBy,
				confirmationPolicy = confirmationPolicy,
				createdAt = row["created_at"]?.jsonPrimitive?.longOrNull ?: 0,
				expiresAt = expiresAt,
			)
		}.getOrNull()
	}.sortedWith(compareBy(PhoneDeviceCommand::createdAt, PhoneDeviceCommand::id))

private fun validPhone(value: String): Boolean =
	value.length <= MAX_PHONE && value.any(Char::isDigit) && value.all { it.isDigit() || it in "+*#(). -\t" }

private fun JsonObject.string(
	key: String,
	trim: Boolean = true,
): String? {
	val primitive = this[key] as? JsonPrimitive ?: return null
	if (!primitive.isString) return null
	val content = if (trim) primitive.content.trim() else primitive.content
	return content.takeIf(String::isNotEmpty)
}

private fun JsonObject.requestedBy(): String? =
	if ("requested_by" !in this) {
		"clara"
	} else {
		string("requested_by")?.takeIf { it.length <= MAX_REQUESTED_BY }
	}

private val UUID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$")
private val KINDS = setOf("message_compose", "call_prepare")
private const val MAX_PHONE = 128
private const val MAX_BODY = 4_000
private const val MAX_REQUESTED_BY = 200
