package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import kotlinx.serialization.json.jsonObject

class TodoDraftTest {
	@Test
	fun `todo validation rejects missing title and malformed dates`() {
		assertEquals("A title is required", TodoDraft().validationError())
		assertEquals("Use YYYY-MM-DD HH:MM for the due date", TodoDraft(title = "Call", due = "tomorrow").validationError())
		assertNull(TodoDraft(title = "Call", due = "2026-08-25 09:30").validationError())
		assertEquals(
			"Choose a due date before adding a reminder",
			TodoDraft(title = "Call", reminderMinutesBefore = 10).validationError(),
		)
	}

	@Test
	fun `todo payload preserves dependencies and structured due date`() {
		val payload =
			TodoDraft(
				"Call",
				tags = "admin, calls",
				due = "2026-08-25 09:30",
				dependencyIds = setOf(4, 2),
				reminderMinutesBefore = 60,
			).payload(8)
		assertEquals("8", payload["id"].toString())
		assertEquals("[2,4]", payload["dependencyIds"].toString())
		assertEquals("9", (payload["dueAt"] as kotlinx.serialization.json.JsonObject)["hour"].toString())
		assertEquals("60", payload["metadata"]!!.jsonObject["reminderMinutesBefore"].toString())
	}

	@Test
	fun `todo drafts round trip through durable storage`() {
		val draft =
			TodoDraft("Call", "Bring notes", "urgent", "work, phone", "2026-08-25 09:30", setOf(4, 2), 10)

		assertEquals(draft, parseStoredTodoDraft(storedTodoDraft(draft)))
		assertNull(parseStoredTodoDraft("{broken"))
	}
}
