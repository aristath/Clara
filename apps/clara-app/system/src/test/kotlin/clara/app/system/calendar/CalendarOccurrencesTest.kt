package clara.app.system.calendar

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.LocalDateTime
import java.time.ZoneId

class CalendarOccurrencesTest {
	@Test
	fun `expands recurrence sets and replaces moved or cancelled instances`() {
		val daily = rule("daily", count = 5)
		val rows =
			listOf(
				event(
					1,
					"2026-08-03T09:00",
					daily,
					recurrenceSet(
						sourceIds = listOf("android:phone:event:42"),
						rules = listOf(daily),
						additionalDates = listOf(epoch("2026-08-10T09:00")),
						exclusionRules = listOf(rule("weekly", byDay = "we")),
						excludedDates = listOf(epoch("2026-08-04T09:00")),
					),
				),
				event(
					2,
					"2026-08-08T11:00",
					null,
					recurrenceSet(
						sourceIds = listOf("android:phone:event:43"),
						exceptionOf = "android:phone:event:42",
						originalStart = epoch("2026-08-06T09:00"),
					),
				),
				event(
					3,
					"2026-08-07T09:00",
					null,
					recurrenceSet(
						sourceIds = listOf("android:phone:event:44"),
						exceptionOf = "android:phone:event:42",
						originalStart = epoch("2026-08-07T09:00"),
						cancelled = true,
					),
				),
			)

		val result = expandCalendarOccurrences(rows, epoch("2026-08-03T00:00"), epoch("2026-08-11T00:00"))
		assertFalse(result.truncated)
		assertEquals(
			listOf(1 to "2026-08-03T09:00", 2 to "2026-08-08T11:00", 1 to "2026-08-10T09:00"),
			result.occurrences.map { it.itemId to it.localDateTime("UTC", false).toString() },
		)
		assertTrue(result.occurrences.single { it.itemId == 2 }.recurring)
	}

	@Test
	fun `ignores stale provider exceptions after the Clara recurrence changes`() {
		val original = rule("daily", count = 5)
		val changed = rule("daily", count = 2)
		val row =
			event(
				1,
				"2026-08-03T09:00",
				changed,
				recurrenceSet(
					sourceIds = listOf("series"),
					rules = listOf(original),
					additionalDates = listOf(epoch("2026-08-10T09:00")),
					excludedDates = listOf(epoch("2026-08-04T09:00")),
				),
			)

		val result = expandCalendarOccurrences(listOf(row), epoch("2026-08-03T00:00"), epoch("2026-08-11T00:00"))
		assertEquals(
			listOf("2026-08-03T09:00", "2026-08-04T09:00"),
			result.occurrences.map { it.localDateTime("UTC", false).toString() },
		)
	}

	@Test
	fun `keeps wall time stable across daylight saving and reports bounded high frequency expansion`() {
		val athens =
			event(
				1,
				"2026-03-28T09:00",
				rule("daily", count = 3),
				recurrenceSet(
					sourceIds = listOf("athens"),
					rules = listOf(rule("daily", count = 3)),
				),
				"Europe/Athens",
			)
		val result = expandCalendarOccurrences(listOf(athens), epoch("2026-03-27T00:00"), epoch("2026-04-01T00:00"))
		assertEquals(
			listOf("2026-03-28T09:00", "2026-03-29T09:00", "2026-03-30T09:00"),
			result.occurrences.map { it.localDateTime("Europe/Athens", false).toString() },
		)

		val frequent = event(2, "2026-03-28T09:00", rule("secondly"), recurrenceSet(listOf("fast"), listOf(rule("secondly"))))
		val bounded = expandCalendarOccurrences(listOf(frequent), epoch("2026-03-28T09:00"), epoch("2026-03-28T10:00"), 10)
		assertEquals(10, bounded.occurrences.size)
		assertTrue(bounded.truncated)
	}

	@Test
	fun `finds Core parity adjacent recurrences across daylight saving`() {
		val at =
			buildJsonObject {
				put("year", 2026); put("month", 3); put("day", 28)
				put("hour", 9); put("minute", 0); put("timeZone", "Europe/Athens")
			}
		val now = java.time.Instant.parse("2026-03-30T06:05:00Z").toEpochMilli()

		val adjacent =
			adjacentCalendarRecurrenceOccurrences(
				at,
				rule("daily"),
				now,
				now - 24 * 60 * 60_000L,
			)

		assertEquals(java.time.Instant.parse("2026-03-30T06:00:00Z").toEpochMilli(), adjacent.previous?.epochMs)
		assertEquals(30, adjacent.previous?.at?.get("day")?.toString()?.toInt())
		assertEquals(java.time.Instant.parse("2026-03-31T06:00:00Z").toEpochMilli(), adjacent.next?.epochMs)
		assertEquals("Europe/Athens", adjacent.next?.at?.get("timeZone")?.toString()?.trim('"'))
	}

	@Test
	fun `explicitly disabled custom recurrence immediately becomes one event`() {
		val row =
			event(
				1,
				"2026-08-03T09:00",
				null,
				recurrenceSet(
					sourceIds = listOf("custom"),
					additionalDates = listOf(epoch("2026-08-05T09:00"), epoch("2026-08-07T09:00")),
				),
				recurrenceSetDisabled = true,
			)

		val result = expandCalendarOccurrences(listOf(row), epoch("2026-08-01T00:00"), epoch("2026-08-10T00:00"))

		assertEquals(listOf("2026-08-03T09:00"), result.occurrences.map { it.localDateTime("UTC", false).toString() })
	}

	@Test
	fun `malformed recurrence remains visible and reports incomplete expansion`() {
		val malformed = buildJsonObject { put("@type", "RecurrenceRule"); put("frequency", "not-a-frequency") }
		val row = event(1, "2026-08-03T09:00", malformed, recurrenceSet(listOf("broken"), listOf(malformed)))

		val result = expandCalendarOccurrences(listOf(row), epoch("2026-08-01T00:00"), epoch("2026-08-10T00:00"))

		assertEquals(listOf("2026-08-03T09:00"), result.occurrences.map { it.localDateTime("UTC", false).toString() })
		assertTrue(result.truncated)
	}
}

private fun event(
	id: Int,
	start: String,
	recurrence: JsonObject?,
	recurrenceSet: JsonObject,
	timeZone: String = "UTC",
	recurrenceSetDisabled: Boolean = false,
): JsonObject {
	val date = LocalDateTime.parse(start)
	return buildJsonObject {
		put("id", id)
		put(
			"at",
			buildJsonObject {
				put("year", date.year); put("month", date.monthValue); put("day", date.dayOfMonth)
				put("hour", date.hour); put("minute", date.minute); put("timeZone", timeZone)
			},
		)
		put("recurrence", recurrence ?: JsonNull)
		put(
			"metadata",
			buildJsonObject {
				put("recurrenceSet", recurrenceSet)
				if (recurrenceSetDisabled) put("recurrenceSetDisabled", true)
			},
		)
	}
}

private fun recurrenceSet(
	sourceIds: List<String>,
	rules: List<JsonObject> = emptyList(),
	additionalDates: List<Long> = emptyList(),
	exclusionRules: List<JsonObject> = emptyList(),
	excludedDates: List<Long> = emptyList(),
	exceptionOf: String? = null,
	originalStart: Long? = null,
	cancelled: Boolean = false,
): JsonObject =
	buildJsonObject {
		put("@type", "RecurrenceSet")
		put("sourceIds", buildJsonArray { sourceIds.forEach { add(JsonPrimitive(it)) } })
		put("rules", buildJsonArray { rules.forEach(::add) })
		put("additionalDates", buildJsonArray { additionalDates.forEach { add(JsonPrimitive(it)) } })
		put("exclusionRules", buildJsonArray { exclusionRules.forEach(::add) })
		put("excludedDates", buildJsonArray { excludedDates.forEach { add(JsonPrimitive(it)) } })
		exceptionOf?.let { put("exceptionOf", it) }
		originalStart?.let { put("originalStart", it) }
		put("cancelled", cancelled)
	}

private fun rule(frequency: String, count: Int? = null, byDay: String? = null): JsonObject =
	buildJsonObject {
		put("@type", "RecurrenceRule")
		put("frequency", frequency)
		count?.let { put("count", it) }
		byDay?.let {
			put(
				"byDay",
				buildJsonArray { add(buildJsonObject { put("@type", "NDay"); put("day", it) }) },
			)
		}
	}

private fun epoch(value: String, zoneId: String = "UTC"): Long =
	LocalDateTime.parse(value).atZone(ZoneId.of(zoneId)).toInstant().toEpochMilli()
