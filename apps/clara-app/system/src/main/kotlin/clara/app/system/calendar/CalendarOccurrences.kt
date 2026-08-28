package clara.app.system.calendar

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.dmfs.rfc5545.recur.RecurrenceRule
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.TimeZone
import java.util.TreeSet

data class CalendarOccurrence(
	val itemId: Int,
	val startEpochMs: Long,
	val recurring: Boolean,
) {
	val key: String = "$itemId:$startEpochMs"
}

data class CalendarOccurrenceExpansion(
	val occurrences: List<CalendarOccurrence>,
	val truncated: Boolean,
)

data class AdjacentCalendarOccurrence(
	val epochMs: Long,
	val at: JsonObject,
)

data class AdjacentCalendarOccurrences(
	val previous: AdjacentCalendarOccurrence?,
	val next: AdjacentCalendarOccurrence?,
)

/**
 * Finds the latest recurrence in the catch-up window and the first recurrence
 * after [now]. This mirrors Core's inclusive-previous/exclusive-next scan while
 * retaining the rule's configured wall time across daylight-saving changes.
 */
fun adjacentCalendarRecurrenceOccurrences(
	at: JsonObject,
	recurrence: JsonObject,
	now: Long,
	catchupFrom: Long,
	maxCatchupOccurrences: Int = 100_000,
): AdjacentCalendarOccurrences {
	require(now >= 0 && catchupFrom in 0..now)
	require(maxCatchupOccurrences > 0)
	val encoded = recurrenceRuleString(recurrence) ?: error("Calendar recurrence is invalid")
	val zoneId = at.string("timeZone") ?: "UTC"
	val zone = ZoneId.of(zoneId)
	val anchor = datePartsEpochMs(at)
	val iterator = RecurrenceRule(encoded, RecurrenceRule.RfcMode.RFC2445_LAX).iterator(anchor, TimeZone.getTimeZone(zone))
	iterator.fastForward(catchupFrom)
	var previous: Long? = null
	var visited = 0
	while (iterator.hasNext() && iterator.peekMillis() <= now) {
		if (visited++ >= maxCatchupOccurrences) error("Calendar recurrence catch-up is too frequent")
		previous = iterator.nextMillis()
	}
	val next = if (iterator.hasNext()) iterator.nextMillis() else null
	return AdjacentCalendarOccurrences(
		previous = previous?.let { AdjacentCalendarOccurrence(it, occurrenceDateParts(it, at, zone)) },
		next = next?.let { AdjacentCalendarOccurrence(it, occurrenceDateParts(it, at, zone)) },
	)
}

/** Expands mirrored Clara events locally so the calendar remains useful offline. */
fun expandCalendarOccurrences(
	rows: List<JsonObject>,
	fromEpochMs: Long,
	toEpochMsExclusive: Long,
	maxOccurrencesPerRule: Int = 20_000,
): CalendarOccurrenceExpansion {
	require(toEpochMsExclusive > fromEpochMs) { "Calendar occurrence range must be positive" }
	require(maxOccurrencesPerRule > 0) { "Calendar occurrence limit must be positive" }
	val items = rows.mapNotNull(::calendarItem)
	val suppressions = recurrenceSuppressions(items)
	var truncated = false
	val occurrences =
		items.flatMap { item ->
			val extension = item.extension
			if (extension?.cancelled == true) return@flatMap emptyList()
			val extensionApplies = extensionApplies(item.recurrence, extension)
			val rules =
				when {
					item.recurrence == null -> emptyList()
					extensionApplies && extension?.rules?.isNotEmpty() == true -> extension.rules
					else -> listOf(item.recurrence)
				}
			val additionalDates = if (extensionApplies) extension?.additionalDates.orEmpty() else emptyList()
			val exclusionRules = if (extensionApplies) extension?.exclusionRules.orEmpty() else emptyList()
			val excludedDates = if (extensionApplies) extension?.excludedDates.orEmpty() else emptyList()
			val suppressed = extension?.sourceIds.orEmpty().flatMap { suppressions[it].orEmpty() }.toSet()
			val recurring = rules.isNotEmpty() || additionalDates.isNotEmpty()
			if (!recurring) {
				return@flatMap if (item.startEpochMs in fromEpochMs until toEpochMsExclusive) {
					listOf(CalendarOccurrence(item.id, item.startEpochMs, extension?.exceptionOf != null))
				} else {
					emptyList()
				}
			}

			val included = TreeSet<Long>()
			for (rule in rules) {
				val expansion = expandRule(rule, item.startEpochMs, item.timeZone, fromEpochMs, toEpochMsExclusive, maxOccurrencesPerRule)
				included += expansion.values
				truncated = truncated || expansion.truncated
			}
			included += additionalDates.filter { it in fromEpochMs until toEpochMsExclusive }
			val excluded = TreeSet<Long>()
			for (rule in exclusionRules) {
				val expansion = expandRule(rule, item.startEpochMs, item.timeZone, fromEpochMs, toEpochMsExclusive, maxOccurrencesPerRule)
				excluded += expansion.values
				truncated = truncated || expansion.truncated
			}
			excluded += excludedDates
			excluded += suppressed
			included.asSequence().filterNot(excluded::contains).map { CalendarOccurrence(item.id, it, true) }.toList()
		}.sortedWith(compareBy(CalendarOccurrence::startEpochMs, CalendarOccurrence::itemId))
	return CalendarOccurrenceExpansion(occurrences, truncated)
}

private data class CalendarItem(
	val id: Int,
	val startEpochMs: Long,
	val timeZone: TimeZone,
	val recurrence: JsonObject?,
	val extension: RecurrenceExtension?,
)

private data class RecurrenceExtension(
	val sourceIds: List<String>,
	val rules: List<JsonObject>,
	val additionalDates: List<Long>,
	val exclusionRules: List<JsonObject>,
	val excludedDates: List<Long>,
	val exceptionOf: String?,
	val originalStart: Long?,
	val cancelled: Boolean,
)

private data class RuleExpansion(val values: List<Long>, val truncated: Boolean)

private fun calendarItem(row: JsonObject): CalendarItem? {
	val id = row.int("id") ?: return null
	val at = row.obj("at") ?: return null
	val metadata = row.obj("metadata")
	val allDay = row.bool("all_day") == true || row.int("all_day") == 1 || row.bool("allDay") == true
	val zoneId = if (allDay) "UTC" else (at.string("timeZone") ?: ZoneId.systemDefault().id)
	val zone = runCatching { ZoneId.of(zoneId) }.getOrNull() ?: return null
	val start =
		runCatching {
			LocalDateTime.of(
				at.int("year") ?: return null,
				at.int("month") ?: return null,
				at.int("day") ?: return null,
				at.int("hour") ?: 0,
				at.int("minute") ?: 0,
				at.int("second") ?: 0,
			).atZone(zone).toInstant().toEpochMilli()
		}.getOrNull() ?: return null
	return CalendarItem(
		id = id,
		startEpochMs = start,
		timeZone = TimeZone.getTimeZone(zone),
		recurrence = row.obj("recurrence"),
		extension =
			if (metadata?.bool("recurrenceSetDisabled") == true) {
				null
			} else {
				recurrenceExtension(metadata?.obj("recurrenceSet"))
			},
	)
}

private fun recurrenceExtension(value: JsonObject?): RecurrenceExtension? {
	if (value?.string("@type") != "RecurrenceSet") return null
	return RecurrenceExtension(
		sourceIds = value.strings("sourceIds"),
		rules = value.objects("rules"),
		additionalDates = value.longs("additionalDates"),
		exclusionRules = value.objects("exclusionRules"),
		excludedDates = value.longs("excludedDates"),
		exceptionOf = value.string("exceptionOf"),
		originalStart = value.long("originalStart"),
		cancelled = value.bool("cancelled") == true,
	)
}

private fun recurrenceSuppressions(items: List<CalendarItem>): Map<String, Set<Long>> =
	buildMap<String, MutableSet<Long>> {
		items.forEach { item ->
			val extension = item.extension ?: return@forEach
			val parent = extension.exceptionOf ?: return@forEach
			val original = extension.originalStart ?: return@forEach
			getOrPut(parent, ::mutableSetOf).add(original)
		}
	}

private fun extensionApplies(current: JsonObject?, extension: RecurrenceExtension?): Boolean =
	when {
		extension == null -> false
		extension.rules.isEmpty() -> current == null
		else -> current == extension.rules.first()
	}

private fun expandRule(
	rule: JsonObject,
	startEpochMs: Long,
	timeZone: TimeZone,
	fromEpochMs: Long,
	toEpochMsExclusive: Long,
	limit: Int,
): RuleExpansion {
	val encoded = recurrenceRuleString(rule) ?: return RuleExpansion(emptyList(), false)
	return runCatching {
		val iterator = RecurrenceRule(encoded, RecurrenceRule.RfcMode.RFC2445_LAX).iterator(startEpochMs, timeZone)
		iterator.fastForward(fromEpochMs)
		val values = ArrayList<Long>()
		while (iterator.hasNext() && iterator.peekMillis() < toEpochMsExclusive && values.size < limit) {
			values += iterator.nextMillis()
		}
		RuleExpansion(values, iterator.hasNext() && iterator.peekMillis() < toEpochMsExclusive)
	}.getOrElse {
		RuleExpansion(
			values = listOf(startEpochMs).filter { value -> value in fromEpochMs until toEpochMsExclusive },
			truncated = true,
		)
	}
}

internal fun recurrenceRuleString(rule: JsonObject): String? {
	val frequency = rule.string("frequency")?.uppercase() ?: return null
	val fields = mutableListOf("FREQ=$frequency")
	rule.int("interval")?.let { fields += "INTERVAL=$it" }
	rule.string("firstDayOfWeek")?.let { fields += "WKST=${it.uppercase()}" }
	rule["byDay"].asArray().orEmpty().mapNotNull(JsonElement::asObject).takeIf(List<JsonObject>::isNotEmpty)?.let { days ->
		fields +=
			"BYDAY=" +
				days.joinToString(",") { day ->
					"${day.int("nthOfPeriod")?.toString().orEmpty()}${day.string("day")?.uppercase().orEmpty()}"
				}
	}
	rule.strings("byMonth").takeIf(List<String>::isNotEmpty)?.let { fields += "BYMONTH=${it.joinToString(",")}" }
	for ((name, key) in RULE_ARRAY_FIELDS) {
		rule.primitiveStrings(key).takeIf(List<String>::isNotEmpty)?.let { fields += "$name=${it.joinToString(",")}" }
	}
	rule.int("count")?.let { fields += "COUNT=$it" }
	rule.string("until")?.let { fields += "UNTIL=${it.replace("-", "").replace(":", "")}" }
	rule.string("rscale")?.let { fields += "RSCALE=${it.uppercase()}" }
	rule.string("skip")?.let { fields += "SKIP=${it.uppercase()}" }
	return fields.joinToString(";")
}

internal fun datePartsEpochMs(at: JsonObject): Long {
	val zone = ZoneId.of(at.string("timeZone") ?: "UTC")
	val local =
		LocalDateTime.of(
			at.int("year") ?: error("Calendar date year is missing"),
			at.int("month") ?: error("Calendar date month is missing"),
			at.int("day") ?: error("Calendar date day is missing"),
			at.int("hour") ?: 0,
			at.int("minute") ?: 0,
			at.int("second") ?: 0,
			(at.int("millisecond") ?: 0) * 1_000_000,
		)
	val offsets = zone.rules.getValidOffsets(local)
	require(offsets.isNotEmpty()) { "Calendar date is not a valid local time" }
	return local.toInstant(offsets.first()).toEpochMilli()
}

private fun occurrenceDateParts(
	epochMs: Long,
	template: JsonObject,
	zone: ZoneId,
): JsonObject {
	val date = Instant.ofEpochMilli(epochMs).atZone(zone)
	val hasTime = listOf("hour", "minute", "second", "millisecond").any(template::containsKey)
	return buildJsonObject {
		put("year", date.year)
		put("month", date.monthValue)
		put("day", date.dayOfMonth)
		if (hasTime) {
			put("hour", date.hour)
			if ("minute" in template || date.minute != 0) put("minute", date.minute)
			if ("second" in template || date.second != 0) put("second", date.second)
			val millisecond = date.nano / 1_000_000
			if ("millisecond" in template || millisecond != 0) put("millisecond", millisecond)
		}
		template.string("timeZone")?.let { put("timeZone", it) }
	}
}

private val RULE_ARRAY_FIELDS =
	listOf(
		"BYMONTHDAY" to "byMonthDay",
		"BYYEARDAY" to "byYearDay",
		"BYWEEKNO" to "byWeekNo",
		"BYHOUR" to "byHour",
		"BYMINUTE" to "byMinute",
		"BYSECOND" to "bySecond",
		"BYSETPOS" to "bySetPosition",
	)

fun CalendarOccurrence.localDateTime(timeZone: String, allDay: Boolean): LocalDateTime {
	val zone = if (allDay) ZoneOffset.UTC else ZoneId.of(timeZone)
	return LocalDateTime.ofInstant(Instant.ofEpochMilli(startEpochMs), zone)
}

private fun JsonObject.obj(name: String): JsonObject? = get(name) as? JsonObject
private fun JsonObject.string(name: String): String? = (get(name) as? JsonPrimitive)?.contentOrNull
private fun JsonObject.int(name: String): Int? = (get(name) as? JsonPrimitive)?.intOrNull
private fun JsonObject.long(name: String): Long? = (get(name) as? JsonPrimitive)?.longOrNull
private fun JsonObject.bool(name: String): Boolean? = (get(name) as? JsonPrimitive)?.booleanOrNull
private fun JsonObject.strings(name: String): List<String> =
	get(name).asArray().orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
private fun JsonObject.primitiveStrings(name: String): List<String> =
	get(name).asArray().orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
private fun JsonObject.objects(name: String): List<JsonObject> = get(name).asArray().orEmpty().mapNotNull(JsonElement::asObject)
private fun JsonObject.longs(name: String): List<Long> =
	get(name).asArray().orEmpty().mapNotNull { (it as? JsonPrimitive)?.longOrNull }
private fun JsonElement?.asArray(): JsonArray? = this as? JsonArray
private fun JsonElement.asObject(): JsonObject? = this as? JsonObject
