package clara.app.system.calendar

import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class PhoneCalendarEventsTest {
	@Test
	fun `event payload preserves recurrence exceptions attendees reminders and provider extensions`() {
		val payload =
			phoneCalendarEventPayload(
				row(),
				attendees = listOf(ProviderAttendee("Alex", "alex@example.com", 1, 1, 1, "identity", "namespace")),
				reminders = listOf(ProviderReminder(15, 1)),
				extended = listOf(ProviderExtendedProperty("conferenceData", "opaque-provider-value")),
			)

		assertEquals("original-sync", payload.getValue("original_sync_id").jsonPrimitive.content)
		assertEquals(1_777L, payload.getValue("original_instance_time").jsonPrimitive.content.toLong())
		assertEquals("EXDATE", payload.getValue("exdate").jsonPrimitive.content)
		assertEquals("alex@example.com", payload.getValue("attendees").jsonArray.single().jsonObject.getValue("email").jsonPrimitive.content)
		assertEquals(15, payload.getValue("reminders").jsonArray.single().jsonObject.getValue("minutes").jsonPrimitive.content.toInt())
		assertEquals(
			"opaque-provider-value",
			payload.getValue("extended").jsonObject.getValue("extended_properties").jsonArray.single().jsonObject.getValue("value").jsonPrimitive.content,
		)
	}

	@Test
	fun `event etags are stable but change for meaningful provider data`() {
		val first = phoneCalendarEventPayload(row())
		assertEquals(phoneCalendarEventEtag(first), phoneCalendarEventEtag(phoneCalendarEventPayload(row())))
		assertNotEquals(phoneCalendarEventEtag(first), phoneCalendarEventEtag(phoneCalendarEventPayload(row(title = "Changed"))))
		assertTrue(phoneCalendarEventEtag(first).matches(Regex("[0-9a-f]{64}")))
	}

	@Test
	fun `calendar idempotency keys satisfy the live pipe contract without losing operation identity`() {
		val keys =
			listOf("upsert", "remove", "result").map { operation ->
				phoneCalendarIdempotencyKey(operation, "provider-calendar:event:etag")
			}

		assertEquals(3, keys.distinct().size)
		keys.forEach { key ->
			assertEquals(64, key.length)
			assertTrue(key.matches(Regex("[0-9a-zA-Z-]{16,64}")))
		}
		assertEquals(
			phoneCalendarIdempotencyKey("upsert", "provider-calendar:event:etag"),
			phoneCalendarIdempotencyKey("upsert", "provider-calendar:event:etag"),
		)
		assertNotEquals(
			phoneCalendarIdempotencyKey("upsert", "provider-calendar:event:etag"),
			phoneCalendarIdempotencyKey("upsert", "provider-calendar:event:changed-etag"),
		)
	}

	@Test
	fun `unordered provider child rows have one canonical payload and etag`() {
		val attendees =
			listOf(
				ProviderAttendee("Zoe", "zoe@example.com", 1, 1, 1, null, null),
				ProviderAttendee("Alex", "alex@example.com", 1, 1, 1, null, null),
			)
		val reminders = listOf(ProviderReminder(30, 1), ProviderReminder(10, 1))
		val extended = listOf(ProviderExtendedProperty("z", "last"), ProviderExtendedProperty("a", "first"))
		val first = phoneCalendarEventPayload(row(), attendees, reminders, extended)
		val reordered = phoneCalendarEventPayload(row(), attendees.reversed(), reminders.reversed(), extended.reversed())

		assertEquals(first, reordered)
		assertEquals(phoneCalendarEventEtag(first), phoneCalendarEventEtag(reordered))
		assertEquals("alex@example.com", first.getValue("attendees").jsonArray.first().jsonObject.getValue("email").jsonPrimitive.content)
		assertEquals(10, first.getValue("reminders").jsonArray.first().jsonObject.getValue("minutes").jsonPrimitive.content.toInt())
	}

	private fun row(title: String = "Planning") =
		ProviderCalendarEventRow(
			providerEventId = "42",
			title = title,
			description = "Notes",
			location = "Office",
			allDay = false,
			dtStart = 1_000,
			dtEnd = 2_000,
			duration = null,
			eventTimeZone = "Europe/Athens",
			endTimeZone = "Europe/Athens",
			rrule = "FREQ=WEEKLY",
			rdate = "RDATE",
			exrule = "EXRULE",
			exdate = "EXDATE",
			availability = 0,
			accessLevel = 3,
			status = 1,
			organizer = "user-1@example.invalid",
			guestsCanModify = false,
			guestsCanInviteOthers = true,
			guestsCanSeeGuests = true,
			originalId = "original",
			originalSyncId = "original-sync",
			originalInstanceTime = 1_777,
			originalAllDay = false,
			customAppPackage = "provider",
			customAppUri = "provider://event/42",
			eventColor = -123,
		)
}
