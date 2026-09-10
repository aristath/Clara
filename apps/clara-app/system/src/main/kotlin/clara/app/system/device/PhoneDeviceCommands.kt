package clara.app.system.device

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.net.Uri
import android.os.Bundle
import android.provider.AlarmClock
import android.provider.ContactsContract
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import clara.app.system.R
import clara.app.system.accessibility.AccessibilityRisk
import clara.app.system.accessibility.AccessibilityWorkflow
import clara.app.system.accessibility.parseAccessibilityWorkflow
import clara.app.system.context.PhoneContextAccess
import clara.app.system.context.PhoneLocationCollector
import clara.app.system.context.PhoneLocationMode
import clara.app.system.context.PhoneLocationPrecision
import clara.app.system.contacts.PhoneContactAccess
import clara.app.system.contacts.PhoneContactWriter
import clara.app.system.health.PhoneHealthWriteRequest
import clara.app.system.health.PhoneHealthCatalog
import clara.app.system.health.parsePhoneHealthWrite
import clara.app.system.notifications.NotificationActionReceiver
import clara.app.system.notifications.ClaraNotifications
import clara.app.system.notifications.ClaraNotificationListenerService
import clara.app.system.notifications.stableLocalNotificationId
import clara.app.system.notifications.PhoneNotificationAccess
import clara.app.system.notifications.withClaraAppearance
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.net.URI
import java.security.MessageDigest
import java.time.LocalDate
import java.time.MonthDay
import kotlin.math.roundToInt

data class PhoneContactLabeledValue(
	val value: String,
	val label: String?,
)

data class PhoneContactRelationship(
	val name: String,
	val label: String?,
)

data class PhoneContactDraft(
	val displayName: String?,
	val phones: List<PhoneContactLabeledValue>,
	val emails: List<PhoneContactLabeledValue>,
	val organization: String?,
	val jobTitle: String?,
	val notes: String?,
	val birthday: String?,
	val relationships: List<PhoneContactRelationship>,
	val suppliedFields: Set<String> = emptySet(),
)

data class PhoneDeviceCommand(
	val id: String,
	val kind: String,
	val recipient: String?,
	val body: String?,
	val phoneNumber: String?,
	val contactId: String?,
	val expectedProviderFingerprint: String? = null,
	val contactDraft: PhoneContactDraft?,
	val locationPrecision: PhoneLocationPrecision?,
	val navigationQuery: String?,
	val navigationLatitude: Double?,
	val navigationLongitude: Double?,
	val navigationLabel: String?,
	val navigationMode: String?,
	val alarmHour: Int? = null,
	val alarmMinutes: Int? = null,
	val alarmMessage: String? = null,
	val alarmDays: List<Int> = emptyList(),
	val timerSeconds: Int? = null,
	val timerMessage: String? = null,
	val flashlightEnabled: Boolean? = null,
	val volumeStream: String? = null,
	val volumeAction: String? = null,
	val volumeLevelPercent: Int? = null,
	val mediaAction: String? = null,
	val mediaPackageName: String? = null,
	val dndMode: String? = null,
	val appPackageName: String? = null,
	val settingsPage: String? = null,
	val settingsPackageName: String? = null,
	val linkUrl: String? = null,
	val emailTo: List<String> = emptyList(),
	val emailCc: List<String> = emptyList(),
	val emailBcc: List<String> = emptyList(),
	val emailSubject: String? = null,
	val emailBody: String? = null,
	val documentSource: String? = null,
	val documentKey: String? = null,
	val documentSha256: String? = null,
	val clipboardText: String? = null,
	val clipboardSensitive: Boolean? = null,
	val healthWrite: PhoneHealthWriteRequest? = null,
	val accessibilityWorkflow: AccessibilityWorkflow?,
	val requestedBy: String,
	val confirmationPolicy: String,
	val createdAt: Long,
	val expiresAt: Long,
)

data class PhoneDeviceCommandResult(
	val status: String,
	val message: String? = null,
	val observationId: String? = null,
	val healthRecordId: String? = null,
	val clipboardText: String? = null,
)

data class PhoneDeviceCommandEnvelope(
	val command: PhoneDeviceCommand,
	val fingerprint: String,
)

fun interface PhoneCallLauncher {
	fun launch(intent: Intent)
}

sealed interface PhoneCallExecutionResult {
	data object Executed : PhoneCallExecutionResult

	data object PermissionRequired : PhoneCallExecutionResult

	data class Blocked(val message: String) : PhoneCallExecutionResult
}

internal enum class PhoneLocationCommandRoute {
	FOREGROUND,
	BACKGROUND,
	NOTIFY,
	WAIT_FOR_APP,
}

internal fun phoneLocationCommandRoute(
	backgroundLocationGranted: Boolean,
	appVisible: Boolean,
	canNotify: Boolean,
): PhoneLocationCommandRoute =
	when {
		appVisible -> PhoneLocationCommandRoute.FOREGROUND
		backgroundLocationGranted -> PhoneLocationCommandRoute.BACKGROUND
		canNotify -> PhoneLocationCommandRoute.NOTIFY
		else -> PhoneLocationCommandRoute.WAIT_FOR_APP
	}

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
		val canNotify = canPost(context)
		val locationState by lazy { PhoneContextAccess(context).state() }
		val contactWriter by lazy { PhoneContactWriter(context) }
		val contactAccess by lazy { PhoneContactAccess(context) }
		var changed = 0

		for ((id, delivery) in deliveries.toMap()) {
			when {
				id !in byId -> {
					cancel(context, id, delivery.notificationId)
					db.removePhoneDeviceCommandDelivery(id)
					deliveries.remove(id)
					changed += 1
				}
				shouldResetAutomaticContactDelivery(byId[id]?.kind, delivery.status) -> {
					cancel(context, id, delivery.notificationId)
					db.removePhoneDeviceCommandDelivery(id)
					deliveries.remove(id)
					changed += 1
				}
				delivery.status == "processing" && delivery.updatedAt <= now - processingLease(byId[id]) && byId[id]?.kind == "health_write" -> {
					cancel(context, id, delivery.notificationId)
					db.removePhoneDeviceCommandDelivery(id)
					deliveries.remove(id)
					changed += 1
				}
				delivery.status == "processing" && delivery.updatedAt <= now - processingLease(byId[id]) -> {
					report(
						context,
						db,
						id,
						PhoneDeviceCommandResult("failed", "Confirmation was interrupted; the action was not repeated."),
					)
					cancel(context, id, delivery.notificationId)
					changed += 1
				}
				delivery.status == "awaiting" && byId[id]?.kind != "location_current" && TAG_PREFIX + id !in activeTags -> {
					db.removePhoneDeviceCommandDelivery(id)
					deliveries.remove(id)
					changed += 1
				}
				delivery.status == "awaiting" && byId[id]?.kind == "location_current" -> {
					val route =
						phoneLocationCommandRoute(
							backgroundLocationGranted = locationState.permissions.backgroundLocation,
							appVisible = ClaraNotifications.visibility.appVisible,
							canNotify = canNotify,
						)
					val shouldRequeue =
						when (route) {
							PhoneLocationCommandRoute.FOREGROUND,
							PhoneLocationCommandRoute.BACKGROUND,
							-> true
							PhoneLocationCommandRoute.NOTIFY -> delivery.notificationId == 0 || TAG_PREFIX + id !in activeTags
							PhoneLocationCommandRoute.WAIT_FOR_APP -> delivery.notificationId != 0
						}
					if (shouldRequeue) {
						if (delivery.notificationId != 0) cancel(context, id, delivery.notificationId)
						db.removePhoneDeviceCommandDelivery(id)
						deliveries.remove(id)
						changed += 1
					}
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
			if (command.kind in CONTACT_SYNC_KINDS) {
				val contactState = contactAccess.state()
				if (
					!contactWriter.canWrite() ||
					!contactState.enabled ||
					!contactState.readGranted
				) continue
				db.markPhoneDeviceCommandAwaiting(command.id, 0, now)
				if (!db.claimPhoneDeviceCommand(command.id, now)) continue
				val result =
					runCatching {
						val draft = command.contactDraft
						if (draft != null && !contactFieldsAllowed(draft.suppliedFields, contactState.fields.mapTo(mutableSetOf()) { it.wireName })) {
							error("The requested contact fields are no longer synchronized")
						}
						val syncResult = when (command.kind) {
							"contact_create" -> contactAccess.reconcileCreatedContact(contactWriter.create(checkNotNull(draft)), db)
							"contact_edit" -> {
								val contactId = checkNotNull(command.contactId)
								val target = db.phoneContactMutationTarget(contactId)
									?: error("The Android contact is no longer available")
								check(target.included && (contactState.mode.wireName != "selected" || target.selected)) {
									"The Android contact is no longer in the synchronized scope"
								}
								val expected = checkNotNull(command.expectedProviderFingerprint)
								check(target.providerFingerprint == expected) { "The contact changed after this edit was requested" }
								contactWriter.edit(Uri.parse(target.providerReference), checkNotNull(draft), expected)
								contactAccess.reconcile(db)
							}
							"contact_delete" -> {
								val contactId = checkNotNull(command.contactId)
								val target = db.phoneContactMutationTarget(contactId)
									?: error("The Android contact is no longer available")
								check(target.included && (contactState.mode.wireName != "selected" || target.selected)) {
									"The Android contact is no longer in the synchronized scope"
								}
								val expected = checkNotNull(command.expectedProviderFingerprint)
								check(target.providerFingerprint == expected) { "The contact changed after deletion was requested" }
								contactWriter.delete(Uri.parse(target.providerReference), expected)
								contactAccess.reconcile(db)
							}
							else -> error("Unsupported contact operation")
						}
						if (syncResult == clara.app.system.contacts.PhoneContactSyncResult.PROVIDER_UNAVAILABLE) {
							error("Android changed the contact but reconciliation failed")
						}
						PhoneDeviceCommandResult("executed", "Contact synchronized with Android")
					}.getOrElse { PhoneDeviceCommandResult("failed", it.message ?: "Android could not update the contact") }
				report(context, db, command.id, result)
				changed += 1
				continue
			}
			if (command.kind == "location_current") {
				when (
					phoneLocationCommandRoute(
						backgroundLocationGranted = locationState.permissions.backgroundLocation,
						appVisible = ClaraNotifications.visibility.appVisible,
						canNotify = canNotify,
					)
				) {
					PhoneLocationCommandRoute.FOREGROUND -> db.markPhoneDeviceCommandAwaiting(command.id, 0, now)
					PhoneLocationCommandRoute.BACKGROUND -> {
						db.markPhoneDeviceCommandAwaiting(command.id, 0, now)
						PhoneLocationCommandWorker.enqueue(context, command.id)
					}
					PhoneLocationCommandRoute.NOTIFY -> {
						val notificationId = stableLocalNotificationId("device-command:${command.id}")
						postLocationRequest(context, command, notificationId)
						db.markPhoneDeviceCommandAwaiting(command.id, notificationId, now)
					}
					PhoneLocationCommandRoute.WAIT_FOR_APP -> db.markPhoneDeviceCommandAwaiting(command.id, 0, now)
				}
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

	/**
	 * Consume on-demand location commands only while Clara is visibly in the
	 * foreground, satisfying Android's while-in-use location boundary.
	 */
	suspend fun fulfillForegroundLocationRequests(context: Context): Int {
		if (!ClaraNotifications.visibility.appVisible) return 0
		val appContext = context.applicationContext
		var fulfilled = 0
		MirrorDb(appContext).use { db ->
			val commands = parsePhoneDeviceCommands(db.rows("deviceCommands").values).associateBy(PhoneDeviceCommand::id)
			for ((id, delivery) in db.phoneDeviceCommandDeliveries()) {
				val command = commands[id] ?: continue
				if (delivery.status != "awaiting" || command.kind != "location_current") continue
				if (!db.claimPhoneDeviceCommand(id)) continue
				if (delivery.notificationId != 0) cancel(appContext, id, delivery.notificationId)
				executeLocationCommand(appContext, db, command)
				fulfilled += 1
			}
		}
		return fulfilled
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
					check(
						command.kind != "accessibility_workflow" && command.kind != "health_write" &&
							command.kind != "document_open" && command.kind != "clipboard_read" && command.kind != "clipboard_write" &&
							command.kind != "call_place",
					) {
						"This action requires its dedicated local review."
					}
					val contactUri =
						command.contactId?.let { contactId ->
							db.phoneContactProviderReference(contactId)?.let(Uri::parse)
						}
					val resultMessage =
						if (command.kind in DIRECT_DEVICE_ACTIONS) {
							executeDirectDeviceAction(context, command)
						} else {
							val destination = destinationIntent(command, contactUri)
							val launch =
								when (command.kind) {
									"navigation_prepare" -> Intent.createChooser(destination, "Choose maps app")
									"email_compose" -> Intent.createChooser(destination, "Choose email app")
									else -> destination
								}.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
							context.startActivity(launch)
							when (command.kind) {
								"message_compose" -> "Messaging app opened"
								"call_prepare" -> "Dialer opened"
								"navigation_prepare" -> "Mapping app opened"
								"alarm_set" -> "Alarm set in the clock app"
								"timer_start" -> "Timer started in the clock app"
								"settings_open" -> "Android settings opened"
								"link_open" -> "Link opened"
								"email_compose" -> "Email app opened"
								"contact_open" -> "Android contact opened"
								else -> error("Unsupported phone device command")
							}
						}
					PhoneDeviceCommandResult(
						"executed",
						resultMessage,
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

	fun envelope(
		db: MirrorDb,
		commandId: String,
	): PhoneDeviceCommandEnvelope? {
		val raw =
			db.rows("deviceCommands").values.firstOrNull { value ->
				runCatching {
					(Json.parseToJsonElement(value) as? JsonObject)?.string("id") == commandId
				}.getOrDefault(false)
			} ?: return null
		val parsed = parsePhoneDeviceCommands(listOf(raw)).singleOrNull() ?: return null
		val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
		return PhoneDeviceCommandEnvelope(parsed, digest.joinToString("") { "%02x".format(it) })
	}

	/**
	 * Execute a direct call only after the dedicated UI has reviewed the exact
	 * immutable command fingerprint and completed strong biometric authentication.
	 * The runtime permission is checked again at the final boundary, before the
	 * command is claimed, so denial leaves it safely reviewable.
	 */
	fun executeReviewedCall(
		context: Context,
		commandId: String,
		expectedFingerprint: String,
		now: Long = System.currentTimeMillis(),
		launcher: PhoneCallLauncher = PhoneCallLauncher { context.startActivity(it) },
	): PhoneCallExecutionResult {
		val appContext = context.applicationContext
		if (ContextCompat.checkSelfPermission(appContext, Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
			return PhoneCallExecutionResult.PermissionRequired
		}
		MirrorDb(appContext).use { db ->
			val delivery = db.phoneDeviceCommandDeliveries()[commandId]
				?: return PhoneCallExecutionResult.Blocked("This call request is no longer available.")
			if (delivery.status != "awaiting") {
				return PhoneCallExecutionResult.Blocked("This call request was already handled.")
			}
			val envelope = envelope(db, commandId)
				?: return PhoneCallExecutionResult.Blocked("This call request is no longer available.")
			val command = envelope.command
			if (
				envelope.fingerprint != expectedFingerprint || command.kind != "call_place" ||
				command.confirmationPolicy != "biometric"
			) {
				return PhoneCallExecutionResult.Blocked("The call request changed. Review the current request again.")
			}
			if (command.expiresAt <= now) {
				if (db.claimPhoneDeviceCommand(commandId, now)) {
					cancel(appContext, commandId, delivery.notificationId)
					report(appContext, db, commandId, PhoneDeviceCommandResult("expired"))
				}
				return PhoneCallExecutionResult.Blocked("This call request expired. Ask Clara to prepare it again.")
			}
			if (!db.claimPhoneDeviceCommand(commandId, now)) {
				return PhoneCallExecutionResult.Blocked("This call request was already handled.")
			}
			cancel(appContext, commandId, delivery.notificationId)
			val failure =
				runCatching { launcher.launch(destinationIntent(command)) }
					.exceptionOrNull()
			if (failure != null) {
				val message = failure.message ?: "Android could not place this call."
				report(appContext, db, commandId, PhoneDeviceCommandResult("failed", message))
				return PhoneCallExecutionResult.Blocked(message)
			}
			report(appContext, db, commandId, PhoneDeviceCommandResult("executed", "Call placed through Android."))
			return PhoneCallExecutionResult.Executed
		}
	}

	internal fun report(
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
				result.observationId?.let { put("observation_id", it) }
				result.healthRecordId?.let { put("health_record_id", it) }
				result.clipboardText?.let { put("clipboard_text", it) }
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
			NotificationChannel(CHANNEL, "Phone actions", NotificationManager.IMPORTANCE_HIGH).apply {
				description = "Phone actions Clara needs you to review or continue"
			},
		)
	}

	@SuppressLint("MissingPermission")
	private fun postConfirmation(
		context: Context,
		command: PhoneDeviceCommand,
		notificationId: Int,
	) {
		val title =
			when (command.kind) {
				"message_compose" -> "Compose message"
				"call_prepare" -> "Prepare call"
				"call_place" -> "Place call"
				"navigation_prepare" -> if (command.navigationMode == "navigate") "Navigate" else "Show on map"
				"alarm_set" -> "Set alarm"
				"timer_start" -> "Start timer"
				"flashlight_set" -> "Change flashlight"
				"volume_adjust" -> "Change volume"
				"media_control" -> "Control media"
				"dnd_set" -> "Change Do Not Disturb"
				"app_open" -> "Open application"
				"settings_open" -> "Open settings"
				"link_open" -> "Open link"
				"email_compose" -> "Compose email"
				"contact_open" -> "Open contact"
				"document_open" -> "Open document"
				"clipboard_read" -> "Review clipboard"
				"clipboard_write" -> "Copy to clipboard"
				"health_write" -> "Review health record"
				"accessibility_workflow" -> "Review device control"
				else -> error("Unsupported phone device command")
			}
		val target =
			when (command.kind) {
				"message_compose" -> command.recipient ?: "New conversation"
				"call_prepare", "call_place" -> checkNotNull(command.phoneNumber)
				"navigation_prepare" -> command.navigationLabel ?: command.navigationQuery ?: "Pinned location"
				"alarm_set" -> alarmSummary(command)
				"timer_start" -> timerSummary(command)
				"flashlight_set" -> if (command.flashlightEnabled == true) "Turn on" else "Turn off"
				"volume_adjust" -> volumeSummary(command)
				"media_control" -> mediaSummary(command)
				"dnd_set" -> doNotDisturbLabel(checkNotNull(command.dndMode))
				"app_open" -> checkNotNull(command.appPackageName)
				"settings_open" -> settingsPageLabel(checkNotNull(command.settingsPage))
				"link_open" -> checkNotNull(command.linkUrl)
				"email_compose" -> command.emailSubject ?: command.emailTo.firstOrNull() ?: "New email draft"
				"contact_open" -> "Synchronized Android contact"
				"document_open" -> command.documentKey?.substringAfterLast('/') ?: "Clara document"
				"clipboard_read" -> "Current text clipboard"
				"clipboard_write" ->
					if (command.clipboardSensitive == true) "Sensitive text · ${command.clipboardText?.length ?: 0} characters"
					else "${command.clipboardText?.length ?: 0} characters"
				"health_write" -> command.healthWrite?.let { PhoneHealthCatalog.require(it.recordType).label } ?: "Health Connect record"
				"accessibility_workflow" -> command.accessibilityWorkflow?.userRequest ?: "Device control workflow"
				else -> command.contactDraft?.displayName ?: "Android contact"
			}
		val detail =
			when (command.kind) {
				"message_compose" -> command.body ?: target
				"call_prepare" -> target
				"call_place" -> "Place this call only after strong biometric confirmation."
				"navigation_prepare" -> navigationSummary(command)
				"alarm_set" -> command.alarmMessage ?: "Create this alarm in the phone's clock app."
				"timer_start" -> command.timerMessage ?: "Start this countdown in the phone's clock app."
				"flashlight_set" -> "Set the phone flashlight to this exact state."
				"volume_adjust" -> "Apply this change to the ${command.volumeStream} audio stream."
				"media_control" -> command.mediaPackageName?.let { "Send this action only to an active session from $it." } ?: "Send this action to Android's highest-priority active media session."
				"dnd_set" -> "Change Clara's Android Do Not Disturb rule to this exact mode."
				"app_open" -> "Open this exact installed Android package."
				"settings_open" -> command.settingsPackageName?.let { "Open ${settingsPageLabel(checkNotNull(command.settingsPage))} for $it." } ?: "Open this standard Android settings page."
				"link_open" -> "Open this complete web address in the chosen browser."
				"email_compose" -> emailSummary(command)
				"contact_open" -> "Open the exact Android contact previously synchronized with Clara."
				"document_open" -> "Download this file privately, verify it, then review its exact name, type, and size before opening it."
				"clipboard_read" -> "Open Clara to inspect the current text clipboard. Nothing is shared until you confirm inside the app."
				"clipboard_write" ->
					if (command.clipboardSensitive == true) "Review this sensitive text inside Clara before copying it."
					else "Review the exact text inside Clara before copying it."
				"health_write" -> "Review exactly what Clara will add to Health Connect. Strong biometric confirmation is required."
				"accessibility_workflow" -> command.accessibilityWorkflow?.let { "${it.steps.size} reviewed steps in ${it.allowedPackages.size} app(s)" } ?: target
				else -> error("Unsupported phone device command")
			}
		val destination =
			when {
				command.kind == "accessibility_workflow" -> "Clara device control"
				command.kind == "health_write" -> "Health Connect"
				command.kind == "call_place" -> "Android call service"
				command.kind.startsWith("contact_") -> "Android Contacts"
				command.kind == "navigation_prepare" -> "Mapping app"
				command.kind == "alarm_set" || command.kind == "timer_start" -> "Clock app"
				command.kind == "app_open" -> "Installed application"
				command.kind == "settings_open" -> "Android Settings"
				command.kind == "link_open" -> "Web browser"
				command.kind == "email_compose" -> "Email app"
				command.kind == "document_open" -> "Document viewer"
				command.kind == "clipboard_read" || command.kind == "clipboard_write" -> "Android clipboard"
				command.kind in DIRECT_DEVICE_ACTIONS -> "Android system"
				command.kind == "message_compose" -> "Messaging app"
				else -> "System dialer"
			}
		val publicVersion =
			NotificationCompat
				.Builder(context, CHANNEL)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara needs confirmation")
				.setContentText("Unlock to review a phone action")
				.build()
		val notification =
			NotificationCompat
				.Builder(context, CHANNEL)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle(title)
				.setContentText(target)
				.setSubText(destination)
				.setStyle(NotificationCompat.BigTextStyle().setBigContentTitle(title).bigText(detail))
				.setOnlyAlertOnce(true)
				.setAutoCancel(false)
				.setOngoing(true)
				.setCategory(NotificationCompat.CATEGORY_RECOMMENDATION)
				.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
				.setPublicVersion(publicVersion)
				.addAction(denyAction(context, command.id))
				.addAction(approveAction(context, command))
				.build()
		NotificationManagerCompat.from(context).notify(TAG_PREFIX + command.id, notificationId, notification)
	}

	@SuppressLint("MissingPermission")
	private fun postLocationRequest(
		context: Context,
		command: PhoneDeviceCommand,
		notificationId: Int,
	) {
		val publicVersion =
			NotificationCompat
				.Builder(context, CHANNEL)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara needs attention")
				.setContentText("Open Clara to continue a location request")
				.build()
		val notification =
			NotificationCompat
				.Builder(context, CHANNEL)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Share current location")
				.setContentText("Open Clara for the bounded ${command.locationPrecision?.wireName ?: "approved"} reading you requested.")
				.setContentIntent(locationLaunchIntent(context, command.id))
				.setOnlyAlertOnce(true)
				.setAutoCancel(false)
				.setOngoing(true)
				.setCategory(NotificationCompat.CATEGORY_STATUS)
				.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
				.setPublicVersion(publicVersion)
				.addAction(denyAction(context, command.id))
				.build()
		NotificationManagerCompat.from(context).notify(TAG_PREFIX + command.id, notificationId, notification)
	}

	private fun locationLaunchIntent(
		context: Context,
		commandId: String,
	): PendingIntent {
		val intent = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName)).apply {
			flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
		}
		return PendingIntent.getActivity(
			context,
			stableLocalNotificationId("device-command-location:$commandId"),
			intent,
			PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
		)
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
		command: PhoneDeviceCommand,
	): NotificationCompat.Action {
		val intent =
			phoneDeviceCommandApprovalIntent(context, command).apply {
				action = ACTION_APPROVE
				putExtra(EXTRA_COMMAND_ID, command.id)
			}
		val pending =
			PendingIntent.getActivity(
				context,
				stableLocalNotificationId("device-command:${command.id}:true"),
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

	fun dismiss(
		context: Context,
		commandId: String,
	) {
		MirrorDb(context.applicationContext).use { db ->
			val delivery = db.phoneDeviceCommandDeliveries()[commandId] ?: return@use
			cancel(context.applicationContext, commandId, delivery.notificationId)
		}
	}

	internal suspend fun executeLocationCommand(
		context: Context,
		db: MirrorDb,
		command: PhoneDeviceCommand,
	) {
		val commandId = command.id
		if (command.kind != "location_current" || command.confirmationPolicy != "preauthorized") {
			report(context, db, commandId, PhoneDeviceCommandResult("failed", "The location request was invalid."))
			return
		}
		if (command.expiresAt <= System.currentTimeMillis()) {
			report(context, db, commandId, PhoneDeviceCommandResult("expired"))
			return
		}
		val access = PhoneContextAccess(context)
		val authority = access.state().effective
		val requested = checkNotNull(command.locationPrecision)
		val blockedMessage =
			when {
				authority.locationMode == PhoneLocationMode.OFF -> "Location access is off on this phone."
				requested == PhoneLocationPrecision.PRECISE && authority.precision != PhoneLocationPrecision.PRECISE ->
					"Precise location is not allowed on this phone."
				else -> null
			}
		if (blockedMessage != null) {
			report(context, db, commandId, PhoneDeviceCommandResult("failed", blockedMessage))
			return
		}
		val existing = db.phoneContextObservation(commandId)
		if (existing != null) {
			report(context, db, commandId, PhoneDeviceCommandResult("executed", "Current location shared with Clara.", existing.id))
			return
		}
		val observation =
			try {
				PhoneLocationCollector(context, access).collectCurrent(
					"current_request",
					requested,
					observationId = commandId,
				)
			} catch (error: CancellationException) {
				report(
					context,
					db,
					commandId,
					PhoneDeviceCommandResult("failed", "Location collection was interrupted before it completed."),
				)
				throw error
			}
		if (observation == null) {
			report(
				context,
				db,
				commandId,
				PhoneDeviceCommandResult("failed", access.state().error ?: "Android could not determine the current location."),
			)
		} else {
			report(
				context,
				db,
				commandId,
				PhoneDeviceCommandResult("executed", "Current location shared with Clara.", observation.id),
			)
		}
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

class PhoneLocationCommandWorker(
	appContext: Context,
	params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
	override suspend fun doWork(): Result {
		val commandId = inputData.getString(INPUT_COMMAND_ID)?.takeIf(UUID::matches) ?: return Result.failure()
		MirrorDb(applicationContext).use { db ->
			val command = parsePhoneDeviceCommands(db.rows("deviceCommands").values).firstOrNull { it.id == commandId }
			if (command == null) {
				db.removePhoneDeviceCommandDelivery(commandId)
				return Result.success()
			}
			if (!db.claimPhoneDeviceCommand(commandId)) return Result.success()
			PhoneDeviceCommands.executeLocationCommand(applicationContext, db, command)
		}
		return Result.success()
	}

	companion object {
		private const val INPUT_COMMAND_ID = "command_id"

		fun enqueue(
			context: Context,
			commandId: String,
		) {
			val request =
				OneTimeWorkRequestBuilder<PhoneLocationCommandWorker>()
					.setInputData(workDataOf(INPUT_COMMAND_ID to commandId))
					.build()
			WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
				"phone-location-command-$commandId",
				ExistingWorkPolicy.KEEP,
				request,
			)
		}
	}
}

fun phoneDeviceCommandApprovalIntent(
	context: Context,
	command: PhoneDeviceCommand,
): Intent =
	when (command.kind) {
		"accessibility_workflow" -> Intent().setClassName(context.packageName, "clara.app.ui.accessibility.AccessibilityReviewActivity")
		"health_write" -> Intent().setClassName(context.packageName, "clara.app.ui.health.HealthWriteReviewActivity")
		"call_place" -> Intent().setClassName(context.packageName, "clara.app.ui.calling.CallReviewActivity")
		"document_open" -> Intent().setClassName(context.packageName, "clara.app.ui.documents.DocumentOpenActivity")
		"clipboard_read", "clipboard_write" -> Intent().setClassName(context.packageName, "clara.app.ui.clipboard.ClipboardReviewActivity")
		else -> Intent(context, DeviceCommandActivity::class.java)
	}

fun destinationIntent(
	command: PhoneDeviceCommand,
	contactUri: Uri? = null,
): Intent =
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
		"call_place" ->
			Intent(Intent.ACTION_CALL, Uri.fromParts("tel", checkNotNull(command.phoneNumber), null)).apply {
				addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			}
		"contact_open" -> {
			val target = checkNotNull(contactUri) { "The Android contact is no longer available on this phone." }
			check(target.scheme == "content" && target.authority == ContactsContract.AUTHORITY) {
				"The Android contact reference is invalid."
			}
			Intent(Intent.ACTION_VIEW, target).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
		}
		"navigation_prepare" ->
			Intent(Intent.ACTION_VIEW, navigationUri(command)).apply {
				addCategory(Intent.CATEGORY_BROWSABLE)
				addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			}
		"alarm_set" ->
			Intent(AlarmClock.ACTION_SET_ALARM).apply {
				putExtra(AlarmClock.EXTRA_HOUR, checkNotNull(command.alarmHour))
				putExtra(AlarmClock.EXTRA_MINUTES, checkNotNull(command.alarmMinutes))
				command.alarmMessage?.let { putExtra(AlarmClock.EXTRA_MESSAGE, it) }
				if (command.alarmDays.isNotEmpty()) putIntegerArrayListExtra(AlarmClock.EXTRA_DAYS, ArrayList(command.alarmDays))
				putExtra(AlarmClock.EXTRA_SKIP_UI, true)
				addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			}
		"timer_start" ->
			Intent(AlarmClock.ACTION_SET_TIMER).apply {
				putExtra(AlarmClock.EXTRA_LENGTH, checkNotNull(command.timerSeconds))
				command.timerMessage?.let { putExtra(AlarmClock.EXTRA_MESSAGE, it) }
				putExtra(AlarmClock.EXTRA_SKIP_UI, true)
				addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			}
		"settings_open" -> settingsIntent(checkNotNull(command.settingsPage), command.settingsPackageName)
		"link_open" ->
			Intent(Intent.ACTION_VIEW, Uri.parse(checkNotNull(command.linkUrl))).apply {
				addCategory(Intent.CATEGORY_BROWSABLE)
				addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			}
		"email_compose" -> emailIntent(command)
		else -> error("Unsupported phone device command")
	}

internal fun executeDirectDeviceAction(
	context: Context,
	command: PhoneDeviceCommand,
): String =
	when (command.kind) {
		"flashlight_set" -> setFlashlight(context, checkNotNull(command.flashlightEnabled))
		"volume_adjust" -> adjustVolume(context, command)
		"media_control" -> controlMedia(context, command)
		"dnd_set" -> setDoNotDisturb(context, checkNotNull(command.dndMode))
		"app_open" -> openApplication(context, checkNotNull(command.appPackageName))
		else -> error("Unsupported direct device action")
	}

private fun openApplication(
	context: Context,
	packageName: String,
): String {
	val sender = context.packageManager.getLaunchIntentSenderForPackage(packageName)
	context.startIntentSender(sender, null, 0, 0, 0)
	return "Application opened"
}

internal fun settingsIntent(
	page: String,
	packageName: String?,
): Intent {
	val action =
		when (page) {
			"general" -> Settings.ACTION_SETTINGS
			"wifi" -> Settings.ACTION_WIFI_SETTINGS
			"bluetooth" -> Settings.ACTION_BLUETOOTH_SETTINGS
			"location" -> Settings.ACTION_LOCATION_SOURCE_SETTINGS
			"display" -> Settings.ACTION_DISPLAY_SETTINGS
			"sound" -> Settings.ACTION_SOUND_SETTINGS
			"notifications" -> Settings.ACTION_ALL_APPS_NOTIFICATION_SETTINGS
			"battery_saver" -> Settings.ACTION_BATTERY_SAVER_SETTINGS
			"privacy" -> Settings.ACTION_PRIVACY_SETTINGS
			"accessibility" -> Settings.ACTION_ACCESSIBILITY_SETTINGS
			"default_apps" -> Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS
			"app_details" -> Settings.ACTION_APPLICATION_DETAILS_SETTINGS
			"app_notifications" -> Settings.ACTION_APP_NOTIFICATION_SETTINGS
			else -> error("Unsupported Android settings page")
		}
	return Intent(action).apply {
		if (page == "app_details") data = Uri.fromParts("package", checkNotNull(packageName), null)
		if (page == "app_notifications") putExtra(Settings.EXTRA_APP_PACKAGE, checkNotNull(packageName))
		addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
	}
}

internal fun emailIntent(command: PhoneDeviceCommand): Intent =
	Intent(Intent.ACTION_SENDTO, Uri.fromParts("mailto", command.emailTo.joinToString(","), null)).apply {
		if (command.emailTo.isNotEmpty()) putExtra(Intent.EXTRA_EMAIL, command.emailTo.toTypedArray())
		if (command.emailCc.isNotEmpty()) putExtra(Intent.EXTRA_CC, command.emailCc.toTypedArray())
		if (command.emailBcc.isNotEmpty()) putExtra(Intent.EXTRA_BCC, command.emailBcc.toTypedArray())
		command.emailSubject?.let { putExtra(Intent.EXTRA_SUBJECT, it) }
		command.emailBody?.let { putExtra(Intent.EXTRA_TEXT, it) }
		addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
	}

private fun setFlashlight(
	context: Context,
	enabled: Boolean,
): String {
	val manager = context.getSystemService(CameraManager::class.java)
	val flashCameras =
		manager.cameraIdList.mapNotNull { id ->
			val characteristics = manager.getCameraCharacteristics(id)
			if (characteristics.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true) {
				id to characteristics.get(CameraCharacteristics.LENS_FACING)
			} else {
				null
			}
		}
	val cameraId = selectFlashCamera(flashCameras) ?: error("This phone does not expose a flashlight.")
	manager.setTorchMode(cameraId, enabled)
	return "Flashlight turned ${if (enabled) "on" else "off"}"
}

internal fun selectFlashCamera(cameras: List<Pair<String, Int?>>): String? =
	cameras.firstOrNull { it.second == CameraCharacteristics.LENS_FACING_BACK }?.first ?: cameras.firstOrNull()?.first

private fun adjustVolume(
	context: Context,
	command: PhoneDeviceCommand,
): String {
	val manager = context.getSystemService(AudioManager::class.java)
	check(!manager.isVolumeFixed) { "Android reports fixed volume on this device." }
	val streamName = checkNotNull(command.volumeStream)
	val stream = volumeStreamType(streamName)
	val action = checkNotNull(command.volumeAction)
	try {
		when (action) {
			"set" -> {
				val minimum = manager.getStreamMinVolume(stream)
				val maximum = manager.getStreamMaxVolume(stream)
				manager.setStreamVolume(
					stream,
					volumeIndex(minimum, maximum, checkNotNull(command.volumeLevelPercent)),
					AudioManager.FLAG_SHOW_UI,
				)
			}
			"raise" -> manager.adjustStreamVolume(stream, AudioManager.ADJUST_RAISE, AudioManager.FLAG_SHOW_UI)
			"lower" -> manager.adjustStreamVolume(stream, AudioManager.ADJUST_LOWER, AudioManager.FLAG_SHOW_UI)
			"mute" -> manager.adjustStreamVolume(stream, AudioManager.ADJUST_MUTE, AudioManager.FLAG_SHOW_UI)
			"unmute" -> manager.adjustStreamVolume(stream, AudioManager.ADJUST_UNMUTE, AudioManager.FLAG_SHOW_UI)
			else -> error("Unsupported volume action")
		}
	} catch (error: SecurityException) {
		throw IllegalStateException(
			"Android blocked this volume change. Grant Do Not Disturb access if it changes the ringer mode.",
			error,
		)
	}
	val minimum = manager.getStreamMinVolume(stream)
	val maximum = manager.getStreamMaxVolume(stream)
	val percent = volumePercent(minimum, maximum, manager.getStreamVolume(stream))
	return "${streamName.replaceFirstChar(Char::uppercase)} volume is $percent%${if (manager.isStreamMute(stream)) " (muted)" else ""}"
}

internal fun volumeStreamType(stream: String): Int =
	when (stream) {
		"media" -> AudioManager.STREAM_MUSIC
		"ring" -> AudioManager.STREAM_RING
		"notification" -> AudioManager.STREAM_NOTIFICATION
		"alarm" -> AudioManager.STREAM_ALARM
		else -> error("Unsupported volume stream")
	}

internal fun volumeIndex(
	minimum: Int,
	maximum: Int,
	percent: Int,
): Int {
	require(maximum >= minimum && percent in 0..100)
	return minimum + ((maximum - minimum) * (percent / 100.0)).roundToInt()
}

internal fun volumePercent(
	minimum: Int,
	maximum: Int,
	value: Int,
): Int {
	require(maximum >= minimum)
	if (maximum == minimum) return 100
	return (((value.coerceIn(minimum, maximum) - minimum) * 100.0) / (maximum - minimum)).roundToInt()
}

private fun controlMedia(
	context: Context,
	command: PhoneDeviceCommand,
): String {
	check(PhoneNotificationAccess(context).listenerGranted()) {
		"Notification access is required to control active media sessions."
	}
	val manager = context.getSystemService(MediaSessionManager::class.java)
	val listener = ComponentName(context, ClaraNotificationListenerService::class.java)
	val sessions = manager.getActiveSessions(listener)
	val controller =
		(
			command.mediaPackageName?.let { packageName -> sessions.firstOrNull { it.packageName == packageName } }
				?: if (command.mediaPackageName == null) sessions.firstOrNull() else null
		)
			?: error(
				command.mediaPackageName?.let { "No active media session belongs to $it." }
					?: "No active media session is available.",
			)
	val requested = checkNotNull(command.mediaAction)
	val action =
		if (requested == "toggle") {
			if (controller.playbackState?.state == PlaybackState.STATE_PLAYING) "pause" else "play"
		} else {
			requested
		}
	val requiredAction = mediaPlaybackAction(action)
	check(controller.playbackState?.actions?.and(requiredAction) != 0L) {
		"${controller.packageName} does not currently support ${mediaActionLabel(action).lowercase()}."
	}
	dispatchMediaControl(controller, action)
	return "${mediaActionLabel(action)} sent to ${controller.packageName}"
}

internal fun mediaPlaybackAction(action: String): Long =
	when (action) {
		"play" -> PlaybackState.ACTION_PLAY
		"pause" -> PlaybackState.ACTION_PAUSE
		"next" -> PlaybackState.ACTION_SKIP_TO_NEXT
		"previous" -> PlaybackState.ACTION_SKIP_TO_PREVIOUS
		"stop" -> PlaybackState.ACTION_STOP
		else -> error("Unsupported media action")
	}

private fun dispatchMediaControl(
	controller: MediaController,
	action: String,
) {
	when (action) {
		"play" -> controller.transportControls.play()
		"pause" -> controller.transportControls.pause()
		"next" -> controller.transportControls.skipToNext()
		"previous" -> controller.transportControls.skipToPrevious()
		"stop" -> controller.transportControls.stop()
		else -> error("Unsupported media action")
	}
}

private fun setDoNotDisturb(
	context: Context,
	mode: String,
): String {
	val manager = context.getSystemService(NotificationManager::class.java)
	check(manager.isNotificationPolicyAccessGranted) {
		"Do Not Disturb access is off. Enable it in Clara's Phone access settings."
	}
	manager.setInterruptionFilter(doNotDisturbFilter(mode))
	return "Clara's Do Not Disturb rule is ${doNotDisturbLabel(mode).lowercase()}"
}

internal fun doNotDisturbFilter(mode: String): Int =
	when (mode) {
		"off" -> NotificationManager.INTERRUPTION_FILTER_ALL
		"priority" -> NotificationManager.INTERRUPTION_FILTER_PRIORITY
		"alarms_only" -> NotificationManager.INTERRUPTION_FILTER_ALARMS
		"total_silence" -> NotificationManager.INTERRUPTION_FILTER_NONE
		else -> error("Unsupported Do Not Disturb mode")
	}

private fun mediaActionLabel(action: String): String =
	when (action) {
		"play" -> "Play"
		"pause" -> "Pause"
		"next" -> "Next track"
		"previous" -> "Previous track"
		"stop" -> "Stop"
		else -> error("Unsupported media action")
	}

private fun doNotDisturbLabel(mode: String): String =
	when (mode) {
		"off" -> "Off"
		"priority" -> "Priority only"
		"alarms_only" -> "Alarms only"
		"total_silence" -> "Total silence"
		else -> error("Unsupported Do Not Disturb mode")
	}

internal fun settingsPageLabel(page: String): String =
	when (page) {
		"general" -> "General settings"
		"wifi" -> "Wi-Fi settings"
		"bluetooth" -> "Bluetooth settings"
		"location" -> "Location settings"
		"display" -> "Display settings"
		"sound" -> "Sound settings"
		"notifications" -> "Notification settings"
		"battery_saver" -> "Battery Saver settings"
		"privacy" -> "Privacy settings"
		"accessibility" -> "Accessibility settings"
		"default_apps" -> "Default apps"
		"app_details" -> "Application details"
		"app_notifications" -> "Application notifications"
		else -> error("Unsupported Android settings page")
	}

private fun emailSummary(command: PhoneDeviceCommand): String =
	buildList {
		if (command.emailTo.isNotEmpty()) add("To: ${command.emailTo.joinToString(", ")}")
		if (command.emailCc.isNotEmpty()) add("Cc: ${command.emailCc.joinToString(", ")}")
		if (command.emailBcc.isNotEmpty()) add("Bcc: ${command.emailBcc.joinToString(", ")}")
		command.emailSubject?.let { add("Subject: $it") }
		command.emailBody?.let { add(it) }
	}.joinToString("\n").take(MAX_NOTIFICATION_DETAIL)

internal fun navigationUri(command: PhoneDeviceCommand): Uri {
	require(command.kind == "navigation_prepare")
	val latitude = command.navigationLatitude
	val longitude = command.navigationLongitude
	val query = command.navigationQuery
	val label = command.navigationLabel
	val destination =
		when {
			latitude != null && longitude != null -> {
				val coordinate = "$latitude,$longitude"
				val q = label?.let { "$coordinate($it)" } ?: coordinate
				"geo:$coordinate?q=${Uri.encode(q)}"
			}
			query != null -> "geo:0,0?q=${Uri.encode(query)}"
			else -> error("Navigation destination is missing")
		}
	return Uri.parse(destination)
}

private fun navigationSummary(command: PhoneDeviceCommand): String =
	buildList {
		command.navigationQuery?.let(::add)
		if (command.navigationLatitude != null && command.navigationLongitude != null) {
			add("${command.navigationLatitude}, ${command.navigationLongitude}")
		}
		command.navigationLabel?.let(::add)
	}.joinToString("\n").take(MAX_NOTIFICATION_DETAIL)

private fun alarmSummary(command: PhoneDeviceCommand): String {
	val hour = checkNotNull(command.alarmHour).toString().padStart(2, '0')
	val minute = checkNotNull(command.alarmMinutes).toString().padStart(2, '0')
	val repeat =
		if (command.alarmDays.isEmpty()) "Once"
		else command.alarmDays.joinToString(", ") { ALARM_DAY_LABELS.getValue(it) }
	return "$hour:$minute · $repeat"
}

private fun timerSummary(command: PhoneDeviceCommand): String {
	var remaining = checkNotNull(command.timerSeconds)
	val hours = remaining / 3_600
	remaining %= 3_600
	val minutes = remaining / 60
	val seconds = remaining % 60
	return buildList {
		if (hours > 0) add("$hours hr")
		if (minutes > 0) add("$minutes min")
		if (seconds > 0) add("$seconds sec")
	}.joinToString(" ")
}

private fun volumeSummary(command: PhoneDeviceCommand): String {
	val stream = checkNotNull(command.volumeStream).replaceFirstChar(Char::uppercase)
	return when (checkNotNull(command.volumeAction)) {
		"set" -> "$stream · ${checkNotNull(command.volumeLevelPercent)}%"
		"raise" -> "$stream · raise one step"
		"lower" -> "$stream · lower one step"
		"mute" -> "$stream · mute"
		"unmute" -> "$stream · unmute"
		else -> error("Unsupported volume action")
	}
}

private fun mediaSummary(command: PhoneDeviceCommand): String {
	val action = checkNotNull(command.mediaAction)
	val label = if (action == "toggle") "Play or pause" else mediaActionLabel(action)
	return command.mediaPackageName?.let { "$label · $it" } ?: "$label · active session"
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
			if (confirmationPolicy !in CONFIRMATION_POLICIES) return@runCatching null
			if (kind !in CONTACT_SYNC_KINDS && kind != "location_current" && kind != "accessibility_workflow" && kind != "health_write" && kind != "call_place" && confirmationPolicy != "always") {
				return@runCatching null
			}
			val recipient = row.string("recipient")
			val body = row.string("body", trim = false)?.trim()?.takeIf(String::isNotEmpty)
			val phoneNumber = row.string("phone_number")
			val contactId =
				if (kind == "contact_edit" || kind == "contact_delete" || kind == "contact_open") row.string("contact_id")?.lowercase()?.takeIf(UUID::matches)
				else null
			val expectedProviderFingerprint =
				if (kind == "contact_edit" || kind == "contact_delete") row.string("expected_provider_fingerprint")?.lowercase()?.takeIf(SHA256::matches)
				else null
			val contactDraft = if (kind == "contact_create" || kind == "contact_edit") row.contactDraft() else null
			val locationPrecision =
				if (kind == "location_current") {
					when (row.string("precision")) {
						"approximate" -> PhoneLocationPrecision.APPROXIMATE
						"precise" -> PhoneLocationPrecision.PRECISE
						else -> return@runCatching null
					}
				} else {
					null
				}
			val navigationQuery = if (kind == "navigation_prepare") row.boundedString("query", MAX_NAVIGATION_QUERY) else null
			val navigationLatitude = if (kind == "navigation_prepare") row.finite("latitude", -90.0, 90.0) else null
			val navigationLongitude = if (kind == "navigation_prepare") row.finite("longitude", -180.0, 180.0) else null
			val navigationLabel = if (kind == "navigation_prepare") row.boundedString("label", MAX_CONTACT_NAME) else null
			val navigationMode = if (kind == "navigation_prepare") row.string("mode")?.takeIf { it == "show" || it == "navigate" } else null
			val alarmHour = if (kind == "alarm_set") row.integer("hour", 0, 23) else null
			val alarmMinutes = if (kind == "alarm_set") row.integer("minutes", 0, 59) else null
			val alarmMessage = if (kind == "alarm_set") row.boundedString("message", MAX_CLOCK_MESSAGE) else null
			val alarmDays = if (kind == "alarm_set") row.alarmDays() else emptyList()
			val timerSeconds = if (kind == "timer_start") row.integer("seconds", 1, 86_400) else null
			val timerMessage = if (kind == "timer_start") row.boundedString("message", MAX_CLOCK_MESSAGE) else null
			val flashlightEnabled = if (kind == "flashlight_set") row.boolean("enabled") else null
			val volumeStream = if (kind == "volume_adjust") row.string("stream")?.takeIf { it in VOLUME_STREAMS } else null
			val volumeAction = if (kind == "volume_adjust") row.string("action")?.takeIf { it in VOLUME_ACTIONS } else null
			val volumeLevelPercent = if (kind == "volume_adjust") row.integer("level_percent", 0, 100) else null
			val mediaAction = if (kind == "media_control") row.string("action")?.takeIf { it in MEDIA_ACTIONS } else null
			val mediaPackageName =
				if (kind == "media_control") row.boundedString("package_name", 255)?.takeIf(ANDROID_PACKAGE::matches)
				else null
			val dndMode = if (kind == "dnd_set") row.string("mode")?.takeIf { it in DND_MODES } else null
			val appPackageName = if (kind == "app_open") row.boundedString("package_name", 255)?.takeIf(ANDROID_PACKAGE::matches) else null
			val settingsPage = if (kind == "settings_open") row.string("page")?.takeIf { it in SETTINGS_PAGES } else null
			val settingsPackageName =
				if (kind == "settings_open") row.boundedString("package_name", 255)?.takeIf(ANDROID_PACKAGE::matches)
				else null
			val linkUrl = if (kind == "link_open") row.safeWebUrl("url") else null
			val emailTo = if (kind == "email_compose") row.emailList("to") else emptyList()
			val emailCc = if (kind == "email_compose") row.emailList("cc") else emptyList()
			val emailBcc = if (kind == "email_compose") row.emailList("bcc") else emptyList()
			val emailSubject = if (kind == "email_compose") row.boundedString("subject", MAX_EMAIL_SUBJECT, multiline = true) else null
			val emailBody = if (kind == "email_compose") row.boundedString("body", MAX_EMAIL_BODY, multiline = true) else null
			val documentSource = if (kind == "document_open") row.string("source")?.takeIf { it == "workspace" || it == "asset" } else null
			val documentPath = if (kind == "document_open") row.boundedString("path", MAX_DOCUMENT_PATH) else null
			val documentAssetId =
				if (kind == "document_open") row.boundedString("asset_id", MAX_DOCUMENT_ASSET_ID)?.takeIf(DOCUMENT_ASSET_ID::matches)
				else null
			val documentSha256 =
				if (kind == "document_open") row.string("expected_sha256")?.lowercase()?.takeIf(SHA256::matches)
				else null
			val clipboardText = if (kind == "clipboard_write") row.exactBoundedString("text", MAX_CLIPBOARD_TEXT, multiline = true) else null
			val clipboardSensitive = if (kind == "clipboard_write") row.boolean("sensitive") else null
			val healthWrite = if (kind == "health_write") parsePhoneHealthWrite(row) else null
			val accessibilityWorkflow = if (kind == "accessibility_workflow") parseAccessibilityWorkflow(row) else null
			when (kind) {
				"message_compose" -> {
					if (recipient == null && body == null) return@runCatching null
					if (recipient != null && !validPhone(recipient)) return@runCatching null
					if (body != null && body.length > MAX_BODY) return@runCatching null
				}
				"call_prepare" -> if (phoneNumber == null || !validPhone(phoneNumber) || confirmationPolicy != "always") return@runCatching null
				"call_place" -> if (phoneNumber == null || !validPhone(phoneNumber) || confirmationPolicy != "biometric") return@runCatching null
				"contact_create" -> if (contactDraft == null || confirmationPolicy != "preauthorized") return@runCatching null
				"contact_edit" -> if (contactId == null || expectedProviderFingerprint == null || contactDraft == null || confirmationPolicy != "preauthorized") return@runCatching null
				"contact_delete" -> if (contactId == null || expectedProviderFingerprint == null || confirmationPolicy != "preauthorized") return@runCatching null
				"location_current" -> if (confirmationPolicy != "preauthorized") return@runCatching null
				"navigation_prepare" -> {
					if (confirmationPolicy != "always" || navigationMode == null) return@runCatching null
					if ((navigationLatitude == null) != (navigationLongitude == null)) return@runCatching null
					if (navigationQuery == null && navigationLatitude == null) return@runCatching null
					if (navigationQuery != null && URI_SCHEME.containsMatchIn(navigationQuery)) {
						return@runCatching null
					}
					}
				"alarm_set" -> if (alarmHour == null || alarmMinutes == null) return@runCatching null
				"timer_start" -> if (timerSeconds == null) return@runCatching null
				"flashlight_set" -> if (flashlightEnabled == null) return@runCatching null
				"volume_adjust" -> {
					if (volumeStream == null || volumeAction == null) return@runCatching null
					if (volumeAction == "set" && volumeLevelPercent == null) return@runCatching null
					if (volumeAction != "set" && "level_percent" in row) return@runCatching null
				}
				"media_control" -> {
					if (mediaAction == null) return@runCatching null
					if ("package_name" in row && mediaPackageName == null) return@runCatching null
				}
				"dnd_set" -> if (dndMode == null) return@runCatching null
				"app_open" -> if (appPackageName == null) return@runCatching null
				"settings_open" -> {
					if (settingsPage == null) return@runCatching null
					val requiresPackage = settingsPage == "app_details" || settingsPage == "app_notifications"
					if (requiresPackage != ("package_name" in row) || (requiresPackage && settingsPackageName == null)) {
						return@runCatching null
					}
				}
				"link_open" -> if (linkUrl == null) return@runCatching null
				"email_compose" -> {
					if (emailTo.isEmpty() && emailCc.isEmpty() && emailBcc.isEmpty() && emailSubject == null && emailBody == null) {
						return@runCatching null
					}
				}
				"contact_open" -> if (contactId == null) return@runCatching null
				"document_open" -> {
					if (row.keys.any { it !in COMMAND_ENVELOPE_FIELDS && it !in DOCUMENT_FIELDS }) return@runCatching null
					if ("expected_sha256" in row && documentSha256 == null) return@runCatching null
					when (documentSource) {
						"workspace" -> {
							if (!validDocumentPath(documentPath) || "asset_id" in row) return@runCatching null
						}
						"asset" -> {
							if (documentAssetId == null || documentSha256 == null || "path" in row) return@runCatching null
						}
						else -> return@runCatching null
					}
				}
				"clipboard_read" -> if (row.keys.any { it !in COMMAND_ENVELOPE_FIELDS }) return@runCatching null
				"clipboard_write" -> if (clipboardText == null || clipboardSensitive == null) return@runCatching null
				"health_write" -> if (healthWrite == null || confirmationPolicy != "biometric") return@runCatching null
				"accessibility_workflow" -> {
					if (accessibilityWorkflow == null || confirmationPolicy == "preauthorized") return@runCatching null
					if (accessibilityWorkflow.risk == AccessibilityRisk.SENSITIVE && confirmationPolicy != "biometric") {
						return@runCatching null
					}
				}
			}
			PhoneDeviceCommand(
				id = id,
				kind = kind,
				recipient = recipient,
				body = body,
				phoneNumber = phoneNumber,
				contactId = contactId,
				expectedProviderFingerprint = expectedProviderFingerprint,
				contactDraft = contactDraft,
				locationPrecision = locationPrecision,
				navigationQuery = navigationQuery,
				navigationLatitude = navigationLatitude,
				navigationLongitude = navigationLongitude,
				navigationLabel = navigationLabel,
				navigationMode = navigationMode,
				alarmHour = alarmHour,
				alarmMinutes = alarmMinutes,
				alarmMessage = alarmMessage,
				alarmDays = alarmDays,
				timerSeconds = timerSeconds,
				timerMessage = timerMessage,
				flashlightEnabled = flashlightEnabled,
				volumeStream = volumeStream,
				volumeAction = volumeAction,
				volumeLevelPercent = volumeLevelPercent,
				mediaAction = mediaAction,
				mediaPackageName = mediaPackageName,
				dndMode = dndMode,
				appPackageName = appPackageName,
				settingsPage = settingsPage,
				settingsPackageName = settingsPackageName,
				linkUrl = linkUrl,
				emailTo = emailTo,
				emailCc = emailCc,
				emailBcc = emailBcc,
				emailSubject = emailSubject,
				emailBody = emailBody,
				documentSource = documentSource,
				documentKey = if (documentSource == "workspace") documentPath else documentAssetId,
				documentSha256 = documentSha256,
				clipboardText = clipboardText,
				clipboardSensitive = clipboardSensitive,
				healthWrite = healthWrite,
				accessibilityWorkflow = accessibilityWorkflow,
				requestedBy = requestedBy,
				confirmationPolicy = confirmationPolicy,
				createdAt = row["created_at"]?.jsonPrimitive?.longOrNull ?: 0,
				expiresAt = expiresAt,
			)
		}.getOrNull()
	}.sortedWith(compareBy(PhoneDeviceCommand::createdAt, PhoneDeviceCommand::id))

private fun validPhone(value: String): Boolean =
	value.length <= MAX_PHONE && value.any(Char::isDigit) && value.all { it.isDigit() || it in "+*#(). -\t" }

internal fun contactFieldsAllowed(suppliedFields: Set<String>, synchronizedFields: Set<String>): Boolean =
	suppliedFields.all { field ->
		when (field) {
			"display_name" -> "names"
			"phones" -> "phone_numbers"
			"emails" -> "email_addresses"
			"organization", "job_title" -> "organizations"
			"birthday" -> "birthdays"
			"relationships" -> "relationships"
			"notes" -> "notes"
			else -> return@all false
		} in synchronizedFields
	}

internal fun shouldResetAutomaticContactDelivery(kind: String?, status: String): Boolean =
	kind in CONTACT_SYNC_KINDS && status == "awaiting"

private fun validDocumentPath(value: String?): Boolean =
	value != null &&
		!value.startsWith('/') &&
		'\\' !in value &&
		value.none { it.code == 127 || it.code < 32 } &&
		value.split('/').none { it.isEmpty() || it == "." || it == ".." }

private fun JsonObject.contactDraft(): PhoneContactDraft? {
	val suppliedFields = CONTACT_DRAFT_FIELDS.filterTo(mutableSetOf()) { it in this }
	val displayName = nullableBoundedString("display_name", MAX_CONTACT_NAME)
	val phones = labeledValues("phones", ::validPhone, MAX_PHONE)
	val emails = labeledValues("emails", { EMAIL.matches(it) }, MAX_EMAIL)
	val organization = nullableBoundedString("organization", MAX_CONTACT_NAME)
	val jobTitle = nullableBoundedString("job_title", MAX_CONTACT_NAME)
	val notes = nullableBoundedString("notes", MAX_CONTACT_NOTES, multiline = true)
	val birthday =
		if (this["birthday"] is JsonNull) null
		else nullableBoundedString("birthday", 10)?.takeIf(::validBirthday) ?: if ("birthday" in this) return null else null
	val relationships = relationshipValues()
	if (suppliedFields.isEmpty()) return null
	return PhoneContactDraft(displayName, phones, emails, organization, jobTitle, notes, birthday, relationships, suppliedFields)
}

private fun JsonObject.nullableBoundedString(
	key: String,
	max: Int,
	multiline: Boolean = false,
): String? = if (this[key] is JsonNull) null else boundedString(key, max, multiline)

private fun JsonObject.safeWebUrl(key: String): String? {
	val value = boundedString(key, MAX_URL) ?: return null
	val uri = runCatching { URI(value) }.getOrNull() ?: return null
	if ((uri.scheme != "https" && uri.scheme != "http") || uri.host.isNullOrBlank() || uri.rawUserInfo != null) return null
	return value
}

private fun JsonObject.emailList(key: String): List<String> {
	if (key !in this) return emptyList()
	val values = this[key] as? JsonArray ?: error("$key is invalid")
	if (values.size > MAX_EMAIL_RECIPIENTS) error("$key is invalid")
	val result =
		values.map { element ->
			val primitive = element as? JsonPrimitive ?: error("$key is invalid")
			if (!primitive.isString) error("$key is invalid")
			primitive.content.trim().takeIf { it.length <= MAX_EMAIL && EMAIL.matches(it) }
				?: error("$key is invalid")
		}
	if (result.distinctBy(String::lowercase).size != result.size) error("$key is invalid")
	return result
}

private fun JsonObject.boundedString(
	key: String,
	max: Int,
	multiline: Boolean = false,
): String? {
	if (key !in this) return null
	val value = string(key) ?: error("$key is invalid")
	val invalidControl = value.any { it.code == 127 || it.code < 32 && (!multiline || it !in "\n\r\t") }
	if (value.length > max || invalidControl) error("$key is invalid")
	return value
}

private fun JsonObject.exactBoundedString(
	key: String,
	max: Int,
	multiline: Boolean = false,
): String? {
	val primitive = this[key] as? JsonPrimitive ?: return null
	if (!primitive.isString) return null
	val value = primitive.content
	val invalidControl = value.any { it.code == 127 || it.code < 32 && (!multiline || it !in "\n\r\t") }
	return value.takeIf { it.isNotEmpty() && it.length <= max && !invalidControl }
}

private fun JsonObject.labeledValues(
	key: String,
	validValue: (String) -> Boolean,
	maxValue: Int,
): List<PhoneContactLabeledValue> {
	if (key !in this) return emptyList()
	val values = this[key] as? JsonArray ?: error("$key is invalid")
	if (values.size > MAX_CONTACT_VALUES) error("$key is invalid")
	return values.map { element ->
		val row = element as? JsonObject ?: error("$key is invalid")
		val value = row.boundedString("value", maxValue)?.takeIf(validValue) ?: error("$key is invalid")
		PhoneContactLabeledValue(value, row.boundedString("label", MAX_CONTACT_LABEL))
	}
}

private fun JsonObject.relationshipValues(): List<PhoneContactRelationship> {
	if ("relationships" !in this) return emptyList()
	val values = this["relationships"] as? JsonArray ?: error("relationships are invalid")
	if (values.size > MAX_CONTACT_VALUES) error("relationships are invalid")
	return values.map { element ->
		val row = element as? JsonObject ?: error("relationship is invalid")
		PhoneContactRelationship(
			name = row.boundedString("name", MAX_CONTACT_NAME) ?: error("relationship is invalid"),
			label = row.boundedString("label", MAX_CONTACT_LABEL),
		)
	}
}

private fun validBirthday(value: String): Boolean =
	runCatching {
		if (value.startsWith("--")) MonthDay.parse(value) else LocalDate.parse(value)
	}.isSuccess

private fun JsonObject.string(
	key: String,
	trim: Boolean = true,
): String? {
	val primitive = this[key] as? JsonPrimitive ?: return null
	if (!primitive.isString) return null
	val content = if (trim) primitive.content.trim() else primitive.content
	return content.takeIf(String::isNotEmpty)
}

private fun JsonObject.finite(
	key: String,
	min: Double,
	max: Double,
): Double? {
	if (key !in this) return null
	val value = (this[key] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: error("$key is invalid")
	if (!value.isFinite() || value !in min..max) error("$key is invalid")
	return value
}

private fun JsonObject.integer(
	key: String,
	min: Int,
	max: Int,
): Int? {
	if (key !in this) return null
	return (this[key] as? JsonPrimitive)?.intOrNull?.takeIf { it in min..max } ?: error("$key is invalid")
}

private fun JsonObject.boolean(key: String): Boolean? {
	if (key !in this) return null
	return (this[key] as? JsonPrimitive)?.booleanOrNull ?: error("$key is invalid")
}

private fun JsonObject.alarmDays(): List<Int> {
	if ("days" !in this) return emptyList()
	val values = this["days"] as? JsonArray ?: error("days are invalid")
	if (values.size > 7) error("days are invalid")
	val days = values.map { (it as? JsonPrimitive)?.intOrNull?.takeIf { day -> day in 1..7 } ?: error("days are invalid") }
	if (days.distinct().size != days.size) error("days are invalid")
	return days.sorted()
}

private fun JsonObject.requestedBy(): String? =
	if ("requested_by" !in this) {
		"clara"
	} else {
		string("requested_by")?.takeIf { it.length <= MAX_REQUESTED_BY }
	}

private val UUID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$")
private val KINDS =
	setOf("message_compose", "call_prepare", "call_place", "contact_create", "contact_edit", "contact_delete", "location_current", "navigation_prepare", "alarm_set", "timer_start", "flashlight_set", "volume_adjust", "media_control", "dnd_set", "app_open", "settings_open", "link_open", "email_compose", "contact_open", "document_open", "clipboard_read", "clipboard_write", "health_write", "accessibility_workflow")
private val CONFIRMATION_POLICIES = setOf("always", "biometric", "preauthorized")
private val DIRECT_DEVICE_ACTIONS = setOf("flashlight_set", "volume_adjust", "media_control", "dnd_set", "app_open")
private val CONTACT_SYNC_KINDS = setOf("contact_create", "contact_edit", "contact_delete")
private val CONTACT_DRAFT_FIELDS =
	setOf("display_name", "phones", "emails", "organization", "job_title", "notes", "birthday", "relationships")
private val VOLUME_STREAMS = setOf("media", "ring", "notification", "alarm")
private val VOLUME_ACTIONS = setOf("set", "raise", "lower", "mute", "unmute")
private val MEDIA_ACTIONS = setOf("play", "pause", "toggle", "next", "previous", "stop")
private val DND_MODES = setOf("off", "priority", "alarms_only", "total_silence")
private val SETTINGS_PAGES = setOf("general", "wifi", "bluetooth", "location", "display", "sound", "notifications", "battery_saver", "privacy", "accessibility", "default_apps", "app_details", "app_notifications")
private val EMAIL = Regex("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$")
private val ANDROID_PACKAGE = Regex("^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]+)+$")
private val URI_SCHEME = Regex("^[a-z][a-z0-9+.-]*:|://", RegexOption.IGNORE_CASE)
private const val MAX_PHONE = 128
private const val MAX_EMAIL = 320
private const val MAX_CONTACT_NAME = 500
private const val MAX_CONTACT_LABEL = 100
private const val MAX_CONTACT_VALUES = 20
private const val MAX_CONTACT_NOTES = 200_000
private const val MAX_NOTIFICATION_DETAIL = 2_000
private const val MAX_BODY = 4_000
private const val MAX_REQUESTED_BY = 200
private const val MAX_NAVIGATION_QUERY = 500
private const val MAX_CLOCK_MESSAGE = 200
private const val MAX_URL = 2_048
private const val MAX_EMAIL_RECIPIENTS = 20
private const val MAX_EMAIL_SUBJECT = 500
private const val MAX_EMAIL_BODY = 10_000
private const val MAX_CLIPBOARD_TEXT = 32_768
private const val MAX_DOCUMENT_PATH = 4_096
private const val MAX_DOCUMENT_ASSET_ID = 256

private val COMMAND_ENVELOPE_FIELDS =
	setOf(
		"id",
		"kind",
		"status",
		"requested_by",
		"confirmation_policy",
		"automation_run_id",
		"created_at",
		"expires_at",
	)
private val DOCUMENT_FIELDS = setOf("source", "path", "asset_id", "expected_sha256")
private val DOCUMENT_ASSET_ID = Regex("^[A-Za-z0-9_-]+$")
private val SHA256 = Regex("^[0-9a-f]{64}$")
private const val PROCESSING_LEASE_MS = 5 * 60_000L
private const val ACCESSIBILITY_PROCESSING_LEASE_MS = 15 * 60_000L
private val ALARM_DAY_LABELS = mapOf(1 to "Sun", 2 to "Mon", 3 to "Tue", 4 to "Wed", 5 to "Thu", 6 to "Fri", 7 to "Sat")

private fun processingLease(command: PhoneDeviceCommand?): Long =
	if (command?.kind == "accessibility_workflow") ACCESSIBILITY_PROCESSING_LEASE_MS else PROCESSING_LEASE_MS
