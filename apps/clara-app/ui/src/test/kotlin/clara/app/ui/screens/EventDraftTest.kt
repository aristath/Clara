package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import java.time.LocalDateTime
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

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
			).payload()

		assertEquals("Europe/Athens", payload["at"]!!.jsonObject["timeZone"]!!.jsonPrimitive.content)
		assertEquals("Europe/Athens", availableTimeZones("athens", "UTC").single())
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
				location = "Athens",
				timeZone = "Europe/Athens",
			)

		assertEquals(draft, parseStoredEventDraft(storedEventDraft(draft)))
		assertNull(parseStoredEventDraft("{broken"))
	}
}
