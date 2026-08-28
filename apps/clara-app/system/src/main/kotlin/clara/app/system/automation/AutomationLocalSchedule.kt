package clara.app.system.automation

import clara.app.system.calendar.adjacentCalendarRecurrenceOccurrences
import clara.app.system.calendar.datePartsEpochMs
import clara.app.system.calendar.expandCalendarOccurrences
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

data class AutomationLocalSchedulePlan(
	val due: List<AutomationLocalEvent>,
	val future: List<AutomationLocalEvent>,
	val rescanAt: Long?,
	val errors: List<String>,
)

/**
 * Pure Android counterpart to Core's automation scheduler. Only rules carrying
 * a verified grant are considered, and every event uses Core's exact stable ID
 * and payload shape so either side can suppress a replay deterministically.
 */
fun planAutomationLocalSchedule(
	rules: List<AutomationRule>,
	todoRows: Collection<String>,
	eventRows: Collection<String>,
	calendarLinkRows: Collection<String>,
	deviceCalendarRows: Collection<String>,
	devicePubkey: String,
	now: Long,
	catchupMs: Long = DEFAULT_AUTOMATION_CATCHUP_MS,
	calendarRescanMs: Long = DEFAULT_AUTOMATION_RESCAN_MS,
): AutomationLocalSchedulePlan {
	require(now >= 0 && catchupMs > 0 && calendarRescanMs > 0)
	val todos = todoRows.mapNotNull(::parseObject)
	val events = eventRows.mapNotNull(::parseObject)
	val links = calendarLinkRows.mapNotNull(::parseObject)
	val calendars = deviceCalendarRows.mapNotNull(::parseObject)
	val due = mutableListOf<AutomationLocalEvent>()
	val future = mutableListOf<AutomationLocalEvent>()
	val errors = mutableListOf<String>()
	var needsCalendarRescan = false
	val catchupFrom = if (catchupMs >= now) 0 else now - catchupMs
	for (rule in rules) {
		if (!rule.hasVerifiedLocalGrant(devicePubkey)) continue
		runCatching {
			when (rule.trigger.kind) {
				AutomationTriggerKind.TIME -> planTimeRule(rule, now, catchupFrom)
				AutomationTriggerKind.TODO -> planTodoRule(rule, todos, now, catchupFrom)
				AutomationTriggerKind.CALENDAR -> {
					needsCalendarRescan =
						needsCalendarRescan || rule.trigger.value.text("event")?.equals("starting", true) == true
					planCalendarRule(rule, events, links, calendars, now, catchupFrom, calendarRescanMs)
				}
				else -> emptyList()
			}
		}.onSuccess { candidates ->
			for (event in candidates) {
				if (event.occurredAt <= now) due += event else future += event
			}
		}.onFailure { error ->
			errors += "${rule.name}: ${error.message?.take(500) ?: "invalid local schedule"}"
		}
	}
	val order = compareBy<AutomationLocalEvent>(AutomationLocalEvent::occurredAt).thenBy(AutomationLocalEvent::id)
	return AutomationLocalSchedulePlan(
		due = due.distinctBy(AutomationLocalEvent::id).sortedWith(order),
		future = future.distinctBy(AutomationLocalEvent::id).sortedWith(order),
		rescanAt = if (needsCalendarRescan) Math.addExact(now, calendarRescanMs) else null,
		errors = errors,
	)
}

private fun planTimeRule(
	rule: AutomationRule,
	now: Long,
	catchupFrom: Long,
): List<AutomationLocalEvent> {
	val at = rule.trigger.value.objectValue("at") ?: error("time trigger has no at value")
	val recurrence = rule.trigger.value.objectValue("recurrence")
	if (recurrence == null) {
		val epoch = datePartsEpochMs(at)
		return if (epoch >= catchupFrom) listOf(timeEvent(rule, epoch, at)) else emptyList()
	}
	val adjacent = adjacentCalendarRecurrenceOccurrences(at, recurrence, now, catchupFrom)
	return listOfNotNull(
		adjacent.previous?.takeIf { it.epochMs >= catchupFrom }?.let { timeEvent(rule, it.epochMs, it.at) },
		adjacent.next?.let { timeEvent(rule, it.epochMs, it.at) },
	)
}

private fun timeEvent(
	rule: AutomationRule,
	epochMs: Long,
	at: JsonObject,
): AutomationLocalEvent =
	AutomationLocalEvent(
		id = "time:${rule.id}:$epochMs",
		kind = AutomationTriggerKind.TIME,
		occurredAt = epochMs,
		payload =
			buildJsonObject {
				put("source", "core_scheduler")
				put("scheduledFor", epochMs)
				put("at", at)
			},
		targetRuleId = rule.id,
	)

private fun planTodoRule(
	rule: AutomationRule,
	todos: List<JsonObject>,
	now: Long,
	catchupFrom: Long,
): List<AutomationLocalEvent> {
	if (!rule.trigger.value.text("event").equals("due", true)) return emptyList()
	val minutesBefore = rule.trigger.value.integer("minutesBefore")?.takeIf { it >= 0 } ?: 0
	val leadMs = Math.multiplyExact(minutesBefore.toLong(), 60_000L)
	return todos.mapNotNull { todo ->
		if (todo.bool("done") == true || todo.isArchived()) return@mapNotNull null
		val id = todo.long("id")?.takeIf { it != 0L } ?: return@mapNotNull null
		val dueAt = todo.objectValue("due_at", "dueAt") ?: return@mapNotNull null
		val dueFor = datePartsEpochMs(dueAt)
		val scheduledFor = dueFor - leadMs
		if (scheduledFor < 0 || scheduledFor < catchupFrom) return@mapNotNull null
		val payload =
			buildJsonObject {
				put("event", "due")
				put("minutesBefore", minutesBefore)
				put("todoId", id)
				put("title", todo.text("title").orEmpty())
				put("description", todo.text("description").orEmpty())
				put("priority", todo.text("priority") ?: "normal")
				put("tags", todo.arrayValue("tags") ?: JsonArray(emptyList()))
				put("dependencyIds", todo.arrayValue("dependencies", "dependency_ids", "dependencyIds") ?: JsonArray(emptyList()))
				put("dueAt", dueAt)
				put("dueFor", dueFor)
				put("scheduledFor", scheduledFor)
				put("source", "core_scheduler")
			}
		AutomationLocalEvent(
			id = "todo-due:${rule.id}:$id:$dueFor:$minutesBefore",
			kind = AutomationTriggerKind.TODO,
			occurredAt = scheduledFor,
			payload = payload,
			targetRuleId = rule.id,
		).takeIf(rule::matchesLocalEvent)
	}
}

private fun planCalendarRule(
	rule: AutomationRule,
	events: List<JsonObject>,
	links: List<JsonObject>,
	calendars: List<JsonObject>,
	now: Long,
	catchupFrom: Long,
	rescanMs: Long,
): List<AutomationLocalEvent> {
	if (!rule.trigger.value.text("event").equals("starting", true)) return emptyList()
	val minutesBefore = rule.trigger.value.integer("minutesBefore")?.takeIf { it >= 0 } ?: 0
	val leadMs = Math.multiplyExact(minutesBefore.toLong(), 60_000L)
	val fromStart = Math.addExact(catchupFrom, leadMs)
	val toStart = Math.addExact(Math.addExact(now, rescanMs), leadMs)
	val expansion = expandCalendarOccurrences(events, fromStart, Math.addExact(toStart, 1), 100_000)
	if (expansion.truncated) error("calendar scan was truncated")
	val byId = events.associateBy { it.integer("id") }
	val selectedCalendarIds =
		calendars.filter { it.bool("available") != false && it.bool("selected") == true }
			.mapNotNull { it.text("provider_calendar_id") ?: it.text("id") }
			.toSet()
	val linkIdsByEvent =
		links.filter {
			it.text("entity_type") == "event" &&
				it.text("state") != "pending_delete" &&
				it.text("provider_calendar_id") in selectedCalendarIds
		}.groupBy { it.integer("entity_id") }
			.mapValues { (_, values) -> values.mapNotNull { it.text("provider_calendar_id") }.distinct().sorted() }
	val latestDue = linkedMapOf<Int, AutomationLocalEvent>()
	val earliestFuture = linkedMapOf<Int, AutomationLocalEvent>()
	for (occurrence in expansion.occurrences) {
		val item = byId[occurrence.itemId] ?: continue
		val scheduledFor = occurrence.startEpochMs - leadMs
		if (scheduledFor < 0) continue
		val event =
			matchingCalendarEvent(
				rule,
				item,
				occurrence.startEpochMs,
				scheduledFor,
				minutesBefore,
				linkIdsByEvent[occurrence.itemId].orEmpty(),
			) ?: continue
		if (scheduledFor <= now && scheduledFor >= catchupFrom) {
			val current = latestDue[occurrence.itemId]
			if (current == null || event.occurredAt > current.occurredAt) latestDue[occurrence.itemId] = event
		} else if (scheduledFor > now) {
			val current = earliestFuture[occurrence.itemId]
			if (current == null || event.occurredAt < current.occurredAt) earliestFuture[occurrence.itemId] = event
		}
	}
	return latestDue.values + earliestFuture.values
}

private fun matchingCalendarEvent(
	rule: AutomationRule,
	item: JsonObject,
	startsAt: Long,
	scheduledFor: Long,
	minutesBefore: Int,
	linkedCalendarIds: List<String>,
): AutomationLocalEvent? {
	val configuredIds = rule.trigger.value.arrayValue("calendarIds")?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
	val accepts: (String) -> Boolean = { id -> configuredIds.isEmpty() || configuredIds.any { it.equals(id, true) } }
	val contexts =
		buildList {
			addAll(linkedCalendarIds.filter(accepts).map { it to "android_calendar" })
			if (accepts("clara")) add("clara" to "core_scheduler")
		}
	val id = item.integer("id") ?: return null
	val allDay = item.bool("all_day", "allDay") == true
	val seriesAt = item.objectValue("at") ?: return null
	val at = occurrenceDateParts(startsAt, seriesAt, allDay)
	val metadata = item.objectValue("metadata")
	for ((calendarId, source) in contexts) {
		val payload =
			buildJsonObject {
				put("event", "starting")
				put("minutesBefore", minutesBefore)
				put("eventId", id)
				put("calendarId", calendarId)
				put("title", item.text("title").orEmpty())
				put("description", item.text("description").orEmpty())
				put("allDay", allDay)
				put("at", at)
				put("seriesAt", seriesAt)
				put("duration", item.text("duration") ?: "PT0S")
				put("location", metadata?.text("location")?.let(::JsonPrimitive) ?: JsonNull)
				put("startsAt", startsAt)
				put("scheduledFor", scheduledFor)
				put("source", source)
			}
		val event =
			AutomationLocalEvent(
				id = "calendar-start:${rule.id}:$id:$startsAt:$minutesBefore",
				kind = AutomationTriggerKind.CALENDAR,
				occurredAt = scheduledFor,
				payload = payload,
				targetRuleId = rule.id,
			)
		if (rule.matchesLocalEvent(event)) return event
	}
	return null
}

private fun occurrenceDateParts(
	epochMs: Long,
	template: JsonObject,
	allDay: Boolean,
): JsonObject {
	val zone = if (allDay) ZoneOffset.UTC else ZoneId.of(template.text("timeZone") ?: "UTC")
	val date = Instant.ofEpochMilli(epochMs).atZone(zone)
	val hasTime = listOf("hour", "minute", "second", "millisecond").any(template::containsKey)
	return buildJsonObject {
		put("year", date.year); put("month", date.monthValue); put("day", date.dayOfMonth)
		if (hasTime) {
			put("hour", date.hour)
			if ("minute" in template || date.minute != 0) put("minute", date.minute)
			if ("second" in template || date.second != 0) put("second", date.second)
			val millisecond = date.nano / 1_000_000
			if ("millisecond" in template || millisecond != 0) put("millisecond", millisecond)
		}
		template.text("timeZone")?.let { put("timeZone", it) }
	}
}

private fun parseObject(raw: String): JsonObject? =
	runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()

private fun JsonObject.objectValue(vararg names: String): JsonObject? =
	names.firstNotNullOfOrNull { name ->
		when (val value = this[name]) {
			is JsonObject -> value
			is JsonPrimitive -> runCatching { Json.parseToJsonElement(value.content) as? JsonObject }.getOrNull()
			else -> null
		}
	}

private fun JsonObject.arrayValue(vararg names: String): JsonArray? =
	names.firstNotNullOfOrNull { name ->
		when (val value = this[name]) {
			is JsonArray -> value
			is JsonPrimitive -> runCatching { Json.parseToJsonElement(value.content) as? JsonArray }.getOrNull()
			else -> null
		}
	}

private fun JsonObject.text(name: String): String? = (this[name] as? JsonPrimitive)?.contentOrNull
private fun JsonObject.long(name: String): Long? = (this[name] as? JsonPrimitive)?.longOrNull
private fun JsonObject.integer(name: String): Int? = (this[name] as? JsonPrimitive)?.intOrNull
private fun JsonObject.bool(vararg names: String): Boolean? =
	names.firstNotNullOfOrNull { name ->
		(this[name] as? JsonPrimitive)?.let { it.booleanOrNull ?: it.intOrNull?.let { value -> value != 0 } }
	}

private fun JsonObject.isArchived(): Boolean =
	long("archived_at") != null || long("archivedAt") != null || bool("archived") == true

const val DEFAULT_AUTOMATION_CATCHUP_MS = 24L * 60 * 60_000
const val DEFAULT_AUTOMATION_RESCAN_MS = 60L * 60_000
