package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertTrue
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
		assertTrue("priority" !in payload)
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

	@Test
	fun `open todos put actionable work before blocked work while preserving manual order`() {
		val prerequisite = todo(1, "Prerequisite", sortOrder = 30.0)
		val first = todo(2, "First", sortOrder = 10.0)
		val blocked = todo(3, "Blocked", sortOrder = 1.0, dependencies = listOf(1))

		val ordered = todoDisplayOrder(listOf(blocked, prerequisite, first), completed = false)

		assertEquals(listOf(2, 1, 3), ordered.map(TodoRow::id))
		assertTrue(isTodoBlocked(blocked, listOf(prerequisite, first, blocked).associateBy(TodoRow::id)))
	}

	@Test
	fun `dragging reorders only within the same availability section`() {
		val first = todo(1, "First", sortOrder = 10.0)
		val second = todo(2, "Second", sortOrder = 20.0)
		val blocked = todo(3, "Blocked", sortOrder = 5.0, dependencies = listOf(1))
		val items = listOf(first, second, blocked)
		val byId = items.associateBy(TodoRow::id)

		assertEquals(listOf(2, 1, 3), moveTodoWithinAvailability(items, 0, 1, byId).map(TodoRow::id))
		assertSame(items, moveTodoWithinAvailability(items, 1, 2, byId))
	}

	@Test
	fun `drop assigns a stable order between the new neighbours`() {
		val first = todo(1, "First", sortOrder = 10.0)
		val moved = todo(2, "Moved", sortOrder = 30.0)
		val last = todo(3, "Last", sortOrder = 20.0)
		val items = listOf(first, moved, last)

		assertEquals(15.0, sortOrderAfterDrop(items, moved.id, items.associateBy(TodoRow::id)))
	}

	@Test
	fun `drag persistence requires a changed final order`() {
		val first = todo(1, "First", sortOrder = 10.0)
		val second = todo(2, "Second", sortOrder = 20.0)

		assertEquals(false, todoOrderChanged(null, listOf(first, second)))
		assertEquals(false, todoOrderChanged(listOf(1, 2), listOf(first, second)))
		assertEquals(true, todoOrderChanged(listOf(1, 2), listOf(second, first)))
	}

	private fun todo(
		id: Int,
		title: String,
		sortOrder: Double,
		dependencies: List<Int> = emptyList(),
	) = TodoRow(
		id = id,
		title = title,
		description = "Hidden detail",
		done = false,
		priority = "urgent",
		tags = listOf("hidden"),
		dependencies = dependencies,
		due = "2026-08-27 09:00",
		sortOrder = sortOrder,
		reminderMinutesBefore = 60,
		metadata = kotlinx.serialization.json.JsonObject(emptyMap()),
	)
}
