package clara.app.system.notifications

import android.app.Notification
import android.app.Person
import android.content.Context
import android.os.Process
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.UUID

data class NormalizedPhoneNotification(
	val id: String,
	val notificationKey: String,
	val packageName: String,
	val appName: String,
	val channelId: String,
	val channelName: String?,
	val category: String?,
	val postTime: Long,
	val observedAt: Long,
	val payload: JsonObject,
	val candidate: NotificationCaptureCandidate,
)

object PhoneNotificationNormalizer {
	private const val MAX_TEXT = 12_000
	private const val MAX_LABEL = 500
	private const val MAX_MESSAGES = 50
	private const val MAX_PEOPLE = 30
	private const val MAX_ACTIONS = 20
	private const val DEFAULT_CHANNEL = "(default)"

	fun normalize(
		context: Context,
		sbn: StatusBarNotification,
		ranking: NotificationListenerService.Ranking?,
		lifecycle: String,
		observedAt: Long = System.currentTimeMillis(),
		recordId: String = stableNotificationRecordId(sbn.key, sbn.postTime),
		postedAt: Long = sbn.postTime,
	): NormalizedPhoneNotification {
		val original = sbn.notification
		val visible = visibleNotification(original)
		val extras = visible?.extras
		val channelId = original.channelId?.take(MAX_LABEL).orEmpty().ifBlank { DEFAULT_CHANNEL }
		val appName = applicationLabel(context, sbn.packageName)
		val channelName = ranking?.channel?.name.clean(MAX_LABEL)
		val redaction =
			when {
				original.visibility == Notification.VISIBILITY_SECRET -> "secret"
				original.visibility == Notification.VISIBILITY_PRIVATE && original.publicVersion != null -> "publicVersion"
				else -> "full"
			}
		val people = people(extras)
		val messages = messages(extras)
		val payload =
			buildJsonObject {
				put("id", recordId)
				put("lifecycle", lifecycle)
				put("packageName", sbn.packageName.take(MAX_LABEL))
				put("appName", appName)
				put("channelId", channelId)
				putNullable("channelName", channelName)
				putNullable("category", original.category.clean(100))
				putText("title", extras?.getCharSequence(Notification.EXTRA_TITLE))
				putText("text", extras?.getCharSequence(Notification.EXTRA_TEXT))
				putText("bigText", extras?.getCharSequence(Notification.EXTRA_BIG_TEXT))
				putText("subText", extras?.getCharSequence(Notification.EXTRA_SUB_TEXT))
				putText("conversationTitle", extras?.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE))
				put("people", people)
				put("messages", messages)
				put("postedAt", postedAt)
				put("observedAt", observedAt)
				putNullable("groupKey", sbn.groupKey.clean(MAX_LABEL))
				putNullable("sortKey", original.sortKey.clean(MAX_LABEL))
				put("groupSummary", sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY != 0)
				put("ongoing", sbn.isOngoing)
				put("clearable", sbn.isClearable)
				put("contentIntent", visible?.contentIntent != null)
				put("visibility", original.visibility)
				put("redaction", redaction)
				put("when", original.`when`)
				put("showWhen", original.extras.getBoolean(Notification.EXTRA_SHOW_WHEN, true))
				put("color", original.color)
				put("progress", progress(extras))
				put("actions", actions(visible))
				put("ranking", ranking(ranking))
			}
		return NormalizedPhoneNotification(
			id = recordId,
			notificationKey = sbn.key,
			packageName = sbn.packageName,
			appName = appName,
			channelId = channelId,
			channelName = channelName,
			category = original.category.clean(100),
			postTime = postedAt,
			observedAt = observedAt,
			payload = payload,
			candidate =
				NotificationCaptureCandidate(
					packageName = sbn.packageName,
					channelId = channelId,
					category = original.category,
					ongoing = sbn.isOngoing,
					groupSummary = original.flags and Notification.FLAG_GROUP_SUMMARY != 0,
					systemSource = sbn.uid < Process.FIRST_APPLICATION_UID,
				),
		)
	}

	private fun visibleNotification(notification: Notification): Notification? =
		when {
			notification.visibility == Notification.VISIBILITY_SECRET -> null
			notification.visibility == Notification.VISIBILITY_PRIVATE && notification.publicVersion != null ->
				notification.publicVersion
			else -> notification
		}

	private fun applicationLabel(
		context: Context,
		packageName: String,
	): String =
		runCatching {
			val info = context.packageManager.getApplicationInfo(packageName, 0)
			context.packageManager.getApplicationLabel(info).toString().clean(MAX_LABEL)
		}.getOrNull().orEmpty().ifBlank { packageName.take(MAX_LABEL) }

	private fun people(extras: android.os.Bundle?): JsonArray {
		val list = extras?.getParcelableArrayList(Notification.EXTRA_PEOPLE_LIST, Person::class.java).orEmpty()
		return buildJsonArray {
			for (person in list.take(MAX_PEOPLE)) {
				add(
					buildJsonObject {
						putNullable("name", person.name.clean(MAX_LABEL))
						putNullable("uri", person.uri.clean(MAX_LABEL))
						putNullable("key", person.key.clean(MAX_LABEL))
						put("bot", person.isBot)
						put("important", person.isImportant)
					},
				)
			}
		}
	}

	private fun messages(extras: android.os.Bundle?): JsonArray {
		val bundles = extras?.getParcelableArray(Notification.EXTRA_MESSAGES, android.os.Parcelable::class.java)
		val values = bundles?.let(Notification.MessagingStyle.Message::getMessagesFromBundleArray).orEmpty()
		return buildJsonArray {
			for (message in values.takeLast(MAX_MESSAGES)) {
				add(
					buildJsonObject {
						putText("text", message.text)
						put("timestamp", message.timestamp)
						putNullable("sender", message.senderPerson?.name.clean(MAX_LABEL))
						putNullable("senderUri", message.senderPerson?.uri.clean(MAX_LABEL))
						putNullable("mimeType", message.dataMimeType.clean(200))
					},
				)
			}
		}
	}

	private fun progress(extras: android.os.Bundle?): JsonObject =
		buildJsonObject {
			put("max", extras?.getInt(Notification.EXTRA_PROGRESS_MAX, 0) ?: 0)
			put("value", extras?.getInt(Notification.EXTRA_PROGRESS, 0) ?: 0)
			put("indeterminate", extras?.getBoolean(Notification.EXTRA_PROGRESS_INDETERMINATE, false) ?: false)
		}

	private fun actions(notification: Notification?): JsonArray =
		buildJsonArray {
			for ((index, action) in notification?.actions.orEmpty().take(MAX_ACTIONS).withIndex()) {
				add(
					buildJsonObject {
						put("id", index.toString())
						putNullable("title", action.title.clean(MAX_LABEL))
						put("semanticAction", action.semanticAction)
						put("contextual", action.isContextual)
						put("authenticationRequired", action.isAuthenticationRequired)
						put("remoteInput", !action.remoteInputs.isNullOrEmpty())
						put(
							"remoteInputs",
							buildJsonArray {
								for (input in action.remoteInputs.orEmpty().take(10)) {
									add(
										buildJsonObject {
											put("resultKey", input.resultKey.take(MAX_LABEL))
											putNullable("label", input.label.clean(MAX_LABEL))
											put("freeForm", input.allowFreeFormInput)
											put("choices", JsonArray(input.choices.orEmpty().take(20).map { JsonPrimitive(it.clean(MAX_LABEL).orEmpty()) }))
										},
									)
								}
							},
						)
					},
				)
			}
		}

	private fun ranking(value: NotificationListenerService.Ranking?): JsonObject =
		buildJsonObject {
			if (value == null) return@buildJsonObject
			put("rank", value.rank)
			put("importance", value.importance)
			put("ambient", value.isAmbient)
			put("suspended", value.isSuspended)
			put("matchesInterruptionFilter", value.matchesInterruptionFilter())
			putNullable("conversation", value.conversationShortcutInfo?.shortLabel.clean(MAX_LABEL))
		}

	private fun JsonObjectBuilder.putText(
		key: String,
		value: CharSequence?,
	) = putNullable(key, value.clean(MAX_TEXT))

	private fun JsonObjectBuilder.putNullable(
		key: String,
		value: String?,
	) {
		put(key, value?.let(::JsonPrimitive) ?: JsonNull)
	}

	private fun CharSequence?.clean(max: Int): String? =
		this?.toString()?.replace('\u0000', ' ')?.trim()?.take(max)?.takeIf(String::isNotEmpty)
}

internal fun stableNotificationRecordId(
	notificationKey: String,
	postTime: Long,
): String {
	val source = "$notificationKey\n$postTime".toByteArray(Charsets.UTF_8)
	val bytes = MessageDigest.getInstance("SHA-1").digest(source).copyOf(16)
	bytes[6] = (bytes[6].toInt() and 0x0f or 0x50).toByte()
	bytes[8] = (bytes[8].toInt() and 0x3f or 0x80).toByte()
	val buffer = ByteBuffer.wrap(bytes)
	return UUID(buffer.long, buffer.long).toString()
}
