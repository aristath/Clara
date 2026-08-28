package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import java.time.LocalDateTime
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.add
import kotlinx.serialization.json.put

class EventDraftTest {
	@Test
	fun `event editor validates range and accepted date formats`() {
		assertEquals("A title is required", EventDraft().validationError())
		assertEquals(
			"The event cannot end before it starts",
			EventDraft(title = "Dinner", start = "2026-08-25 20:00", end = "2026-08-25 19:00").validationError(),
		)
		assertNull(EventDraft(title = "Dinner", start = "2026-08-25 20:00", end = "2026-08-25 21:30").validationError())
		assertEquals(
			"Choose a valid time zone",
			EventDraft(title = "Dinner", start = "2026-08-25 20:00", end = "2026-08-25 21:30", timeZone = "Imaginary/Place").validationError(),
		)
	}

	@Test
	fun `duration emits the Core ISO shape`() {
		val start = LocalDateTime.of(2026, 8, 25, 9, 0)
		assertEquals("PT1H30M", eventDuration(start, start.plusMinutes(90), false))
		assertEquals("P3D", eventDuration(start, start.plusDays(2), true))
	}

	@Test
	fun `event payload carries the selected IANA time zone`() {
		val payload =
			EventDraft(
				title = "Dinner",
				start = "2026-08-25 20:00",
				end = "2026-08-25 21:30",
				timeZone = "Europe/Athens",
				reminderMinutesBefore = 10,
			).payload()

		assertEquals("Europe/Athens", payload["at"]!!.jsonObject["timeZone"]!!.jsonPrimitive.content)
		assertEquals("10", payload["metadata"]!!.jsonObject["reminderMinutesBefore"].toString())
		assertEquals("Europe/Athens", availableTimeZones("athens", "UTC").single())
	}

	@Test
	fun `turning off an imported reminder records an explicit provider clear`() {
		val draft =
			EventDraft(
				title = "Dinner",
				start = "2026-08-25 20:00",
				end = "2026-08-25 21:30",
				metadata = buildJsonObject { put("reminderMinutesBefore", 15) },
				reminderMinutesBefore = null,
			)
		assertEquals("true", draft.payload()["metadata"]!!.jsonObject["calendarRemindersDisabled"].toString())
	}

	@Test
	fun `provider people and all reminder offsets remain inspectable`() {
		val metadata =
			buildJsonObject {
				put(
					"androidCalendar",
					buildJsonObject {
						put(
							"attendees",
							buildJsonArray {
								add(buildJsonObject { put("name", "Alex"); put("email", "alex@example.com") })
								add(buildJsonObject { put("name", ""); put("email", "jo@example.com") })
							},
						)
						put(
							"reminders",
							buildJsonArray {
								add(buildJsonObject { put("minutes", 15) })
								add(buildJsonObject { put("minutes", 60) })
							},
						)
					},
				)
			}
		assertEquals(listOf("Alex · alex@example.com", "jo@example.com"), calendarAttendeeLabels(metadata))
		assertEquals(listOf(15, 60), calendarProviderReminderMinutes(metadata))
	}

	@Test
	fun `editing an event preserves its complete recurrence until the user changes it`() {
		val advanced =
			buildJsonObject {
				put("@type", "RecurrenceRule")
				put("frequency", "weekly")
				put("count", 8)
				put("byDay", buildJsonArray { add(buildJsonObject { put("@type", "NDay"); put("day", "mo") }) })
			}
		val draft =
			EventDraft(
				title = "Standup",
				start = "2026-08-25 09:00",
				end = "2026-08-25 09:30",
				recurrence = "weekly",
				recurrenceEnd = "count",
				recurrenceCount = 8,
				originalRecurrence = advanced,
			)
		assertEquals(advanced, draft.payload()["recurrence"])
		assertEquals("daily", draft.copy(recurrence = "daily").payload()["recurrence"]!!.jsonObject["frequency"]!!.jsonPrimitive.content)
		assertEquals(3, draft.copy(recurrence = "daily").payload()["recurrence"]!!.jsonObject.size)
	}

	@Test
	fun `recurrence supports intervals count and an inclusive end date`() {
		val base =
			EventDraft(
				title = "Standup",
				start = "2026-08-25 09:00",
				end = "2026-08-25 09:30",
				recurrence = "weekly",
				recurrenceInterval = 2,
				recurrenceEnd = "count",
				recurrenceCount = 6,
			)
		assertEquals(
			"6",
			base.payload()["recurrence"]!!.jsonObject["count"].toString(),
		)
		assertEquals("2", base.payload()["recurrence"]!!.jsonObject["interval"].toString())
		val until = base.copy(recurrenceEnd = "until", recurrenceCount = null, recurrenceUntil = "2026-12-31")
		assertEquals("2026-12-31T23:59:59", until.payload()["recurrence"]!!.jsonObject["until"]!!.jsonPrimitive.content)
		assertEquals(
			"The repeat cannot end before it starts",
			until.copy(recurrenceUntil = "2025-12-31").validationError(),
		)
	}

	@Test
	fun `custom date series are preserved or explicitly disabled`() {
		val custom =
			EventDraft(
				title = "Imported dates",
				start = "2026-08-25 09:00",
				end = "2026-08-25 09:30",
				recurrence = "custom",
				originalCustomRecurrence = true,
			)
		assertNull(custom.payload()["metadata"]!!.jsonObject["recurrenceSetDisabled"])
		assertEquals("true", custom.copy(recurrence = "none").payload()["metadata"]!!.jsonObject["recurrenceSetDisabled"].toString())
	}

	@Test
	fun `older drafts preserve a custom date series when restored after upgrade`() {
		val restored =
			EventDraft(
				title = "Imported dates",
				start = "2026-08-25 09:00",
				end = "2026-08-25 09:30",
				recurrence = "none",
			)
		val event =
			EventRow(
				id = 7,
				title = "Imported dates",
				description = "",
				allDay = false,
				start = LocalDateTime.of(2026, 8, 25, 9, 0),
				duration = "PT30M",
				recurrence = null,
				location = "",
				timeZone = "Europe/Athens",
				isSeries = true,
			)

		val upgraded = upgradeStoredEventDraft(restored, event)

		assertEquals("custom", upgraded.recurrence)
		assertEquals(true, upgraded.originalCustomRecurrence)
		assertNull(upgraded.payload()["metadata"]!!.jsonObject["recurrenceSetDisabled"])
	}

	@Test
	fun `event drafts round trip through durable storage`() {
		val draft =
			EventDraft(
				title = "Dinner",
				description = "Bring notes",
				allDay = false,
				start = "2026-08-25 20:00",
				end = "2026-08-25 21:30",
				recurrence = "weekly",
				recurrenceInterval = 2,
				recurrenceEnd = "count",
				recurrenceCount = 4,
				originalRecurrence = buildJsonObject { put("@type", "RecurrenceRule"); put("frequency", "weekly"); put("count", 4) },
				location = "Athens",
				timeZone = "Europe/Athens",
				reminderMinutesBefore = 60,
			)

		assertEquals(draft, parseStoredEventDraft(storedEventDraft(draft)))
		assertNull(parseStoredEventDraft("{broken"))
	}

	@Test
	fun `dated todos join events in calendar order without losing todo identity`() {
		val todos =
			datedTodoRows(
				listOf(
					buildJsonObject {
						put("id", 8)
						put("title", "Submit form")
						put("done", true)
						put("priority", "high")
						put("due_at", """{"year":2026,"month":8,"day":25}""")
					},
					buildJsonObject { put("id", 9); put("title", "No date") },
					buildJsonObject {
						put("id", 10)
						put("title", "Archived date")
						put("archived_at", 1)
						put("due_at", """{"year":2026,"month":8,"day":25}""")
					},
				),
			)
		val event =
			EventRow(3, "Lunch", "", false, LocalDateTime.of(2026, 8, 25, 12, 0), "PT1H", null, "", "UTC")

		assertEquals(1, todos.size)
		assertEquals(true, todos.single().allDay)
		assertEquals(true, todos.single().done)
		assertEquals(false, todos.single().blocked)
		assertEquals(listOf("todo:8", "event:3"), calendarAgendaRows(listOf(event), todos).map { it.key })
	}

	@Test
	fun `dated todos expose blocked dependency state`() {
		val todos =
			datedTodoRows(
				listOf(
					buildJsonObject { put("id", 1); put("title", "Prerequisite"); put("done", false) },
					buildJsonObject {
						put("id", 2)
						put("title", "Blocked")
						put("done", false)
						put("dependencyIds", buildJsonArray { add(1) })
						put("dueAt", buildJsonObject { put("year", 2026); put("month", 8); put("day", 25) })
					},
				),
			)

		assertEquals(true, todos.single().blocked)
		assertEquals(listOf("Prerequisite"), todos.single().blockedBy)
	}

	@Test
	fun `dated todos explain missing dependencies without pretending they are complete`() {
		val todos =
			datedTodoRows(
				listOf(
					buildJsonObject {
						put("id", 2)
						put("title", "Blocked")
						put("dependencyIds", buildJsonArray { add(99) })
						put("dueAt", buildJsonObject { put("year", 2026); put("month", 8); put("day", 25) })
					},
				),
			)

		assertEquals(listOf("todo #99"), todos.single().blockedBy)
	}

	@Test
	fun `calendar linkage rows retain ownership blocking and conflict fields`() {
		val links =
			calendarLinkRows(
				listOf(
					buildJsonObject {
						put("id", "link-1")
						put("entity_type", "event")
						put("entity_id", 7)
						put("provider_calendar_id", "42")
						put("ownership", "linked")
						put("state", "conflict")
						put("blocked_reason", "calendar_read_only")
						put("conflict_json", """{"reason":"concurrent_edit","fields":["title","dtstart"]}""")
					},
				),
			)

		assertEquals("linked", links.getValue(7).ownership)
		assertEquals("calendar_read_only", links.getValue(7).blockedReason)
		assertEquals("concurrent_edit", links.getValue(7).conflictReason)
		assertEquals(listOf("title", "dtstart"), links.getValue(7).conflictFields)
	}

	@Test
	fun `device calendars expose only explicitly usable link targets`() {
		val calendars =
			deviceCalendarRows(
				listOf(
					buildJsonObject {
						put("id", "10")
						put("display_name", "Work")
						put("selected", true)
						put("available", true)
						put("writable", true)
					},
				),
			)

		assertEquals(DeviceCalendarRow("10", "Work", selected = true, available = true, writable = true), calendars.single())
	}

	@Test
	fun `calendar linkage status says what will happen without protocol language`() {
		val active = CalendarLinkRow("link", 7, "10", "42", "linked", "active", null, null, emptyList())
		val deviceOnly = active.copy(ownership = "device_only")
		val conflict = active.copy(state = "conflict", conflictReason = "concurrent_edit")

		assertEquals("Linked · Work", calendarLinkStatus(active, "Work"))
		assertEquals("Android · read-only in Clara", calendarLinkStatus(deviceOnly, "Work"))
		assertEquals("Needs a choice", calendarLinkStatus(conflict, "Work"))
	}
}
