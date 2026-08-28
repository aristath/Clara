package clara.app.ui.screens

import clara.app.system.automation.AutomationAction
import clara.app.system.automation.AutomationActionKind
import clara.app.system.automation.AutomationAuthority
import clara.app.system.automation.AutomationRule
import clara.app.system.automation.AutomationRuleDraft
import clara.app.system.automation.AutomationScope
import clara.app.system.automation.AutomationTrigger
import clara.app.system.automation.AutomationTriggerKind
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.time.DateTimeException
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime

internal data class AutomationEditorState(
	val id: String? = null,
	val revision: Long? = null,
	val archived: Boolean = false,
	val name: String = "",
	val enabled: Boolean = true,
	val scope: AutomationScope = AutomationScope.GLOBAL,
	val authority: AutomationAuthority = AutomationAuthority.CONFIRMATION,
	/** Rule-write shape, not Core's normalized stored action shape. */
	val trigger: JsonObject,
	val action: JsonObject,
	val cooldownMs: Long = 0,
	val retentionDays: Int = 90,
) {
	val triggerKind: AutomationTriggerKind
		get() = trigger.string("kind").toTriggerKind() ?: AutomationTriggerKind.TIME

	val actionKind: AutomationActionKind
		get() = action.string("kind").toActionKind() ?: AutomationActionKind.NOTIFY

	val needsPhone: Boolean
		get() = triggerKind in PHONE_TRIGGERS || actionKind == AutomationActionKind.PHONE_COMMAND

	fun withTrigger(kind: AutomationTriggerKind, now: ZonedDateTime = ZonedDateTime.now()): AutomationEditorState =
		copy(
			trigger = defaultAutomationTrigger(kind, now),
			scope = if (kind in PHONE_TRIGGERS) AutomationScope.DEVICE else scope,
		)

	fun withAction(kind: AutomationActionKind): AutomationEditorState =
		copy(
			action = defaultAutomationAction(kind),
			scope = if (kind == AutomationActionKind.PHONE_COMMAND) AutomationScope.DEVICE else scope,
		)

	fun withPhoneCommand(kind: String): AutomationEditorState {
		require(kind in PHONE_COMMAND_KINDS) { "Unsupported phone action" }
		return copy(
			action =
				buildJsonObject {
					put("kind", AutomationActionKind.PHONE_COMMAND.wireValue)
					put("request", defaultPhoneRequest(kind))
			},
			scope = AutomationScope.DEVICE,
			authority = if (kind in ALWAYS_CONFIRMED_PHONE_COMMANDS) AutomationAuthority.CONFIRMATION else authority,
		)
	}

	fun withAuthority(value: AutomationAuthority): AutomationEditorState {
		val allowed = actionKindsForAuthority(value)
		val commandKind = (action["request"] as? JsonObject)?.string("kind")
		return if (
			actionKind in allowed &&
			!(value == AutomationAuthority.EXECUTION && commandKind in ALWAYS_CONFIRMED_PHONE_COMMANDS)
		) {
			copy(authority = value)
		} else {
			copy(authority = value).withAction(allowed.first())
		}
	}

	fun toRuleDraft(): Result<AutomationRuleDraft> =
		runCatching {
			validateTrigger(triggerKind, trigger)
			validateAction(actionKind, action)
			val internalAction =
				if (actionKind == AutomationActionKind.PHONE_COMMAND) {
					val request = action["request"] as? JsonObject ?: error("Choose a phone action")
					val commandKind = request.requiredString("kind", "Choose a phone action")
					AutomationAction(
						actionKind,
						buildJsonObject {
							put("kind", actionKind.wireValue)
							put("commandKind", commandKind)
							put("payload", JsonObject(request.filterKeys { it != "kind" }))
						},
					)
				} else {
					AutomationAction(actionKind, action)
				}
			AutomationRuleDraft(
				name = name,
				enabled = enabled,
				scope = if (needsPhone) AutomationScope.DEVICE else scope,
				trigger = AutomationTrigger(triggerKind, trigger),
				action = internalAction,
				authority = authority,
				cooldownMs = cooldownMs,
				retentionDays = retentionDays,
			).normalized()
		}

	fun encode(): String =
		buildJsonObject {
			id?.let { put("id", it) }
			revision?.let { put("revision", it) }
			put("archived", archived)
			put("name", name)
			put("enabled", enabled)
			put("scope", scope.wireValue)
			put("authority", authority.wireValue)
			put("trigger", trigger)
			put("action", action)
			put("cooldownMs", cooldownMs)
			put("retentionDays", retentionDays)
		}.toString()
}

internal fun newAutomationEditor(now: ZonedDateTime = ZonedDateTime.now()): AutomationEditorState =
	AutomationEditorState(
		trigger = defaultAutomationTrigger(AutomationTriggerKind.TIME, now),
		action = defaultAutomationAction(AutomationActionKind.NOTIFY),
	)

internal fun automationEditorFromRule(rule: AutomationRule): AutomationEditorState =
	AutomationEditorState(
		id = rule.id,
		revision = rule.revision,
		archived = rule.archived,
		name = rule.name,
		enabled = rule.enabled,
		scope = rule.scope,
		authority = rule.authority,
		trigger = rule.trigger.value,
		action = rule.action.mutationValue(),
		cooldownMs = rule.cooldownMs,
		retentionDays = rule.retentionDays,
	)

internal fun decodeAutomationEditor(value: String?): AutomationEditorState? =
	runCatching {
		val row = Json.parseToJsonElement(value ?: return null).jsonObject
		AutomationEditorState(
			id = row.optionalString("id"),
			revision = row["revision"]?.jsonPrimitive?.longOrNull,
			archived = row["archived"]?.jsonPrimitive?.booleanOrNull ?: false,
			name = row.string("name").orEmpty(),
			enabled = row["enabled"]?.jsonPrimitive?.booleanOrNull ?: true,
			scope = row.string("scope").toScope() ?: error("Invalid automation scope"),
			authority = row.string("authority").toAuthority() ?: error("Invalid automation authority"),
			trigger = row["trigger"] as? JsonObject ?: error("Invalid automation trigger"),
			action = row["action"] as? JsonObject ?: error("Invalid automation action"),
			cooldownMs = row["cooldownMs"]?.jsonPrimitive?.longOrNull ?: 0,
			retentionDays = row["retentionDays"]?.jsonPrimitive?.intOrNull ?: 90,
		)
	}.getOrNull()

internal fun defaultAutomationTrigger(
	kind: AutomationTriggerKind,
	now: ZonedDateTime = ZonedDateTime.now(),
): JsonObject =
	when (kind) {
		AutomationTriggerKind.TIME ->
			buildJsonObject {
				put("kind", kind.wireValue)
				put(
					"at",
					buildJsonObject {
						put("year", now.year)
						put("month", now.monthValue)
						put("day", now.dayOfMonth)
						put("hour", now.hour)
						put("minute", now.minute)
						put("timeZone", now.zone.id)
					},
				)
			}
		AutomationTriggerKind.CALENDAR -> eventTrigger(kind, "starting", "minutesBefore" to JsonPrimitive(0))
		AutomationTriggerKind.TODO -> eventTrigger(kind, "due", "minutesBefore" to JsonPrimitive(0))
		AutomationTriggerKind.NOTIFICATION -> eventTrigger(kind, "posted")
		AutomationTriggerKind.LOCATION ->
			buildJsonObject { put("kind", kind.wireValue); put("transition", "enter"); put("placeId", "") }
		AutomationTriggerKind.ACTIVITY ->
			buildJsonObject {
				put("kind", kind.wireValue)
				put("transition", "enter")
				put("activities", buildJsonArray { add(JsonPrimitive("walking")) })
			}
		AutomationTriggerKind.CHARGING -> eventTrigger(kind, "connected", eventKey = "state")
		AutomationTriggerKind.CONNECTIVITY -> eventTrigger(kind, "online", eventKey = "state")
		AutomationTriggerKind.HEALTH ->
			eventTrigger(kind, "created", "recordTypes" to JsonArray(emptyList()))
		AutomationTriggerKind.CLARA ->
			buildJsonObject { put("kind", kind.wireValue); put("eventTypes", JsonArray(emptyList())) }
	}

private fun eventTrigger(
	kind: AutomationTriggerKind,
	event: String,
	vararg fields: Pair<String, kotlinx.serialization.json.JsonElement>,
	eventKey: String = "event",
): JsonObject = JsonObject(mapOf("kind" to JsonPrimitive(kind.wireValue), eventKey to JsonPrimitive(event)) + fields)

internal fun defaultAutomationAction(kind: AutomationActionKind): JsonObject =
	when (kind) {
		AutomationActionKind.RECORD -> buildJsonObject { put("kind", kind.wireValue) }
		AutomationActionKind.NOTIFY ->
			buildJsonObject { put("kind", kind.wireValue); put("title", ""); put("body", "") }
		AutomationActionKind.TODO_CREATE -> buildJsonObject { put("kind", kind.wireValue); put("title", "") }
		AutomationActionKind.ASK_CLARA -> buildJsonObject { put("kind", kind.wireValue); put("prompt", "") }
		AutomationActionKind.PHONE_COMMAND ->
			buildJsonObject {
				put("kind", kind.wireValue)
				put("request", defaultPhoneRequest("flashlight_set"))
			}
	}

internal fun defaultPhoneRequest(kind: String): JsonObject =
	when (kind) {
		"message_compose" -> buildJsonObject { put("kind", kind); put("recipient", ""); put("body", "") }
		"call_prepare" -> buildJsonObject { put("kind", kind); put("phoneNumber", "") }
		"contact_create" -> buildJsonObject { put("kind", kind); put("draft", buildJsonObject { put("displayName", "") }) }
		"contact_edit" -> buildJsonObject { put("kind", kind); put("contactId", ""); put("draft", buildJsonObject { put("displayName", "") }) }
		"location_current" -> buildJsonObject { put("kind", kind); put("precision", "approximate") }
		"navigation_prepare" -> buildJsonObject { put("kind", kind); put("mode", "navigate"); put("query", "") }
		"alarm_set" -> buildJsonObject { put("kind", kind); put("hour", 8); put("minutes", 0) }
		"timer_start" -> buildJsonObject { put("kind", kind); put("seconds", 300) }
		"flashlight_set" -> buildJsonObject { put("kind", kind); put("enabled", true) }
		"volume_adjust" ->
			buildJsonObject { put("kind", kind); put("stream", "media"); put("action", "set"); put("levelPercent", 50) }
		"media_control" -> buildJsonObject { put("kind", kind); put("action", "toggle") }
		"dnd_set" -> buildJsonObject { put("kind", kind); put("mode", "off") }
		"app_open" -> buildJsonObject { put("kind", kind); put("packageName", "") }
		"settings_open" -> buildJsonObject { put("kind", kind); put("page", "general") }
		"link_open" -> buildJsonObject { put("kind", kind); put("url", "") }
		"email_compose" -> buildJsonObject { put("kind", kind); put("to", JsonArray(emptyList())); put("subject", ""); put("body", "") }
		"contact_open" -> buildJsonObject { put("kind", kind); put("contactId", "") }
		"document_open" -> buildJsonObject { put("kind", kind); put("source", "workspace"); put("path", "") }
		"clipboard_read" -> buildJsonObject { put("kind", kind) }
		"clipboard_write" -> buildJsonObject { put("kind", kind); put("text", ""); put("sensitive", false) }
		"health_write" -> buildJsonObject { put("kind", kind); put("record", buildJsonObject {}) }
		"accessibility_workflow" ->
			buildJsonObject {
				put("kind", kind)
				put("userRequest", "")
				put("allowedPackages", JsonArray(emptyList()))
				put("steps", JsonArray(emptyList()))
				put("risk", "ordinary")
			}
		else -> error("Unsupported phone action")
	}

internal fun actionKindsForAuthority(authority: AutomationAuthority): List<AutomationActionKind> =
	when (authority) {
		AutomationAuthority.OBSERVATION -> listOf(AutomationActionKind.RECORD)
		AutomationAuthority.RECOMMENDATION -> listOf(AutomationActionKind.NOTIFY, AutomationActionKind.ASK_CLARA)
		else ->
			listOf(
				AutomationActionKind.NOTIFY,
				AutomationActionKind.TODO_CREATE,
				AutomationActionKind.ASK_CLARA,
				AutomationActionKind.PHONE_COMMAND,
			)
	}

internal fun automationRuleSummary(rule: AutomationRule): String =
	"When ${automationTriggerSummary(rule.trigger.value)}, ${automationActionSummary(rule.action.mutationValue())}"

internal fun automationTriggerSummary(trigger: JsonObject): String =
	when (trigger.string("kind")) {
		"time" -> {
			val at = trigger["at"] as? JsonObject
			val date = at?.let { "%04d-%02d-%02d".format(it.int("year"), it.int("month"), it.int("day")) } ?: "a time"
			val time = at?.int("hour")?.let { hour -> " at %02d:%02d".format(hour, at.int("minute") ?: 0) }.orEmpty()
			"$date$time"
		}
		"calendar" -> "a calendar item is ${trigger.string("event") ?: "changed"}"
		"todo" -> "a todo is ${trigger.string("event") ?: "changed"}"
		"notification" -> "a notification is ${trigger.string("event") ?: "posted"}"
		"location" -> "you ${trigger.string("transition") ?: "enter"} a saved place"
		"activity" -> "you ${trigger.string("transition") ?: "start"} ${trigger.stringList("activities").joinToString(" or ").ifEmpty { "an activity" }}"
		"charging" -> "charging is ${trigger.string("state") ?: "connected"}"
		"connectivity" -> "the phone goes ${trigger.string("state") ?: "online"}"
		"health" -> "health data is ${trigger.string("event") ?: "created"}"
		"clara" -> trigger.stringList("eventTypes").joinToString(" or ").ifEmpty { "Clara reports an event" }
		else -> "the rule matches"
	}

internal fun automationActionSummary(action: JsonObject): String =
	when (action.string("kind")) {
		"record" -> "record it"
		"notify" -> "notify me"
		"todo_create" -> "create a todo"
		"ask_clara" -> "ask Clara"
		"phone_command" -> {
			val request = action["request"] as? JsonObject
			request?.string("kind")?.replace('_', ' ') ?: "perform a phone action"
		}
		else -> "take the configured action"
	}

internal fun authorityLabel(authority: AutomationAuthority): String =
	when (authority) {
		AutomationAuthority.OBSERVATION -> "Observe only"
		AutomationAuthority.RECOMMENDATION -> "Recommend"
		AutomationAuthority.PREPARATION -> "Prepare"
		AutomationAuthority.CONFIRMATION -> "Ask before acting"
		AutomationAuthority.EXECUTION -> "Execute when authorized"
	}

internal fun authorityExplanation(authority: AutomationAuthority): String =
	when (authority) {
		AutomationAuthority.OBSERVATION -> "Records the event and never acts."
		AutomationAuthority.RECOMMENDATION -> "Presents advice without preparing or performing an action."
		AutomationAuthority.PREPARATION -> "Prepares an action for review without performing it."
		AutomationAuthority.CONFIRMATION -> "Waits for your explicit approval before performing the action."
		AutomationAuthority.EXECUTION -> "Runs only actions that are explicitly eligible for unattended execution."
	}

private fun validateTrigger(
	kind: AutomationTriggerKind,
	value: JsonObject,
) {
	when (kind) {
		AutomationTriggerKind.TIME -> {
			val at = value["at"] as? JsonObject ?: error("Choose a date and time")
			val year = at.int("year") ?: error("Choose a valid year")
			val month = at.int("month") ?: error("Choose a valid month")
			val day = at.int("day") ?: error("Choose a valid day")
			try {
				LocalDate.of(year, month, day)
			} catch (_: DateTimeException) {
				error("Choose a valid date")
			}
			at.int("hour")?.let { require(it in 0..23) { "Choose a valid hour" } }
			at.int("minute")?.let { require(it in 0..59) { "Choose a valid minute" } }
			val zone = at.requiredString("timeZone", "Choose a time zone")
			try {
				ZoneId.of(zone)
			} catch (_: DateTimeException) {
				error("Choose a valid time zone")
			}
		}
		AutomationTriggerKind.CALENDAR -> {
			val event = value.requiredString("event", "Choose a calendar event")
			require(event in setOf("created", "updated", "deleted", "starting")) { "Choose a calendar event" }
			validateMinutesBefore(value, event == "starting")
		}
		AutomationTriggerKind.TODO -> {
			val event = value.requiredString("event", "Choose a todo event")
			require(event in setOf("created", "updated", "completed", "reopened", "due")) { "Choose a todo event" }
			validateMinutesBefore(value, event == "due")
		}
		AutomationTriggerKind.NOTIFICATION ->
			require(value.string("event") in setOf("posted", "updated", "removed")) { "Choose a notification event" }
		AutomationTriggerKind.LOCATION -> value.requiredString("placeId", "Choose a saved place")
		AutomationTriggerKind.ACTIVITY -> {
			require(value.string("transition") in setOf("enter", "exit")) { "Choose an activity transition" }
			require(value.stringList("activities").isNotEmpty()) { "Choose at least one activity" }
		}
		AutomationTriggerKind.CHARGING ->
			require(value.string("state") in setOf("connected", "disconnected")) { "Choose a charging state" }
		AutomationTriggerKind.CONNECTIVITY ->
			require(value.string("state") in setOf("online", "offline")) { "Choose a connectivity state" }
		AutomationTriggerKind.HEALTH -> require(value.stringList("recordTypes").isNotEmpty()) { "Choose health record types" }
		AutomationTriggerKind.CLARA -> require(value.stringList("eventTypes").isNotEmpty()) { "Enter at least one Clara event type" }
	}
}

private fun validateMinutesBefore(
	value: JsonObject,
	required: Boolean,
) {
	val minutes = value.int("minutesBefore")
	if (required) require(minutes != null && minutes in 0..43_200) { "Minutes before must be between 0 and 43200" }
	else require(minutes == null) { "Minutes before only applies to starting or due events" }
}

private fun validateAction(
	kind: AutomationActionKind,
	value: JsonObject,
) {
	when (kind) {
		AutomationActionKind.RECORD -> Unit
		AutomationActionKind.NOTIFY -> {
			value.requiredString("title", "Enter a notification title", 160)
			value.requiredString("body", "Enter a notification message", 10_000)
		}
		AutomationActionKind.TODO_CREATE -> value.requiredString("title", "Enter a todo title", 500)
		AutomationActionKind.ASK_CLARA -> value.requiredString("prompt", "Enter a prompt for Clara", 10_000)
		AutomationActionKind.PHONE_COMMAND -> {
			val request = value["request"] as? JsonObject ?: error("Choose a phone action")
			val command = request.requiredString("kind", "Choose a phone action")
			require(command in PHONE_COMMAND_KINDS) { "Choose a supported phone action" }
			validatePhoneRequest(command, request)
		}
	}
}

private fun validatePhoneRequest(
	kind: String,
	request: JsonObject,
) {
	when (kind) {
		"message_compose" ->
			require(request.string("recipient") != null || request.string("body") != null) { "Enter a recipient or message" }
		"call_prepare" -> request.requiredString("phoneNumber", "Enter a phone number", 128)
		"contact_create" -> require((request["draft"] as? JsonObject)?.values?.any { it !is JsonNull && it.toString() != "\"\"" } == true) { "Enter contact details" }
		"contact_edit" -> {
			request.requiredString("contactId", "Choose a contact")
			require((request["draft"] as? JsonObject)?.isNotEmpty() == true) { "Enter contact changes" }
		}
		"location_current" -> require(request.string("precision") in setOf("approximate", "precise")) { "Choose location precision" }
		"navigation_prepare" ->
			require(request.string("query") != null || (request["latitude"]?.jsonPrimitive?.contentOrNull != null && request["longitude"]?.jsonPrimitive?.contentOrNull != null)) {
				"Enter a navigation destination"
			}
		"alarm_set" -> {
			require(request.int("hour") in 0..23) { "Choose an alarm hour" }
			require(request.int("minutes") in 0..59) { "Choose alarm minutes" }
		}
		"timer_start" -> require(request.int("seconds") in 1..86_400) { "Timer length must be between 1 second and 24 hours" }
		"flashlight_set" -> require(request["enabled"]?.jsonPrimitive?.booleanOrNull != null) { "Choose a flashlight state" }
		"volume_adjust" -> {
			require(request.string("stream") in setOf("media", "ring", "notification", "alarm")) { "Choose a volume stream" }
			val action = request.string("action")
			require(action in setOf("set", "raise", "lower", "mute", "unmute")) { "Choose a volume action" }
			if (action == "set") require(request.int("levelPercent") in 0..100) { "Volume must be between 0 and 100" }
		}
		"media_control" -> require(request.string("action") in setOf("play", "pause", "toggle", "next", "previous", "stop")) { "Choose a media action" }
		"dnd_set" -> require(request.string("mode") in setOf("off", "priority", "alarms_only", "total_silence")) { "Choose a Do Not Disturb mode" }
		"app_open" -> request.requiredString("packageName", "Enter an application package")
		"settings_open" -> request.requiredString("page", "Choose a settings page")
		"link_open" -> request.requiredString("url", "Enter a link")
		"email_compose" ->
			require(request.stringList("to").isNotEmpty() || request.string("subject") != null || request.string("body") != null) { "Enter an email recipient or content" }
		"contact_open" -> request.requiredString("contactId", "Choose a contact")
		"document_open" -> {
			val source = request.string("source")
			require(source in setOf("workspace", "asset")) { "Choose a document source" }
			if (source == "workspace") request.requiredString("path", "Enter a workspace path")
			else request.requiredString("assetId", "Enter an asset ID")
		}
		"clipboard_read" -> Unit
		"clipboard_write" -> request.requiredString("text", "Enter clipboard text", 32_768)
		"health_write" -> require((request["record"] as? JsonObject)?.isNotEmpty() == true) { "Configure a Health Connect record" }
		"accessibility_workflow" -> {
			request.requiredString("userRequest", "Describe the accessibility workflow", 1_000)
			require(request.stringList("allowedPackages").isNotEmpty()) { "Choose allowed applications" }
			require((request["steps"] as? JsonArray)?.isNotEmpty() == true) { "Add at least one reviewed step" }
		}
	}
}

private fun JsonObject.requiredString(
	key: String,
	message: String,
	max: Int = 500,
): String = string(key)?.takeIf { it.length <= max } ?: error(message)

internal fun JsonObject.string(key: String): String? =
	(this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }

internal fun JsonObject.optionalString(key: String): String? =
	when (val value = this[key]) {
		null, JsonNull -> null
		is JsonPrimitive -> value.contentOrNull
		else -> null
	}

internal fun JsonObject.int(key: String): Int? = this[key]?.jsonPrimitive?.intOrNull

internal fun JsonObject.stringList(key: String): List<String> =
	(this[key] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()

internal fun JsonObject.withValue(
	key: String,
	value: kotlinx.serialization.json.JsonElement?,
): JsonObject = JsonObject(if (value == null || value is JsonNull) minus(key) else plus(key to value))

internal fun stringArray(values: Collection<String>): JsonArray =
	JsonArray(values.map(String::trim).filter(String::isNotEmpty).distinctBy(String::lowercase).map(::JsonPrimitive))

private fun String?.toScope(): AutomationScope? = AutomationScope.entries.firstOrNull { it.wireValue == this }
private fun String?.toAuthority(): AutomationAuthority? = AutomationAuthority.entries.firstOrNull { it.wireValue == this }
private fun String?.toTriggerKind(): AutomationTriggerKind? = AutomationTriggerKind.entries.firstOrNull { it.wireValue == this }
private fun String?.toActionKind(): AutomationActionKind? = AutomationActionKind.entries.firstOrNull { it.wireValue == this }

private val PHONE_TRIGGERS =
	setOf(
		AutomationTriggerKind.NOTIFICATION,
		AutomationTriggerKind.LOCATION,
		AutomationTriggerKind.ACTIVITY,
		AutomationTriggerKind.CHARGING,
		AutomationTriggerKind.CONNECTIVITY,
		AutomationTriggerKind.HEALTH,
	)

private val ALWAYS_CONFIRMED_PHONE_COMMANDS = setOf("alarm_set", "timer_start")

internal val PHONE_COMMAND_KINDS =
	listOf(
		"message_compose",
		"call_prepare",
		"contact_create",
		"contact_edit",
		"location_current",
		"navigation_prepare",
		"alarm_set",
		"timer_start",
		"flashlight_set",
		"volume_adjust",
		"media_control",
		"dnd_set",
		"app_open",
		"settings_open",
		"link_open",
		"email_compose",
		"contact_open",
		"document_open",
		"clipboard_read",
		"clipboard_write",
		"health_write",
		"accessibility_workflow",
	)
