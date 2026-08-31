package clara.app.ui.screens

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.ZoneId
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

class TodoDraftTest {
	@Test
	fun `todo validation rejects missing title and malformed dates`() {
		assertEquals("A title is required", TodoDraft().validationError())
		assertEquals("Choose a valid due date and time", TodoDraft(title = "Call", due = "tomorrow").validationError())
		assertNull(TodoDraft(title = "Call", due = "2026-08-25").validationError())
		assertNull(TodoDraft(title = "Call", due = "2026-08-25 09:30").validationError())
		assertEquals(
			"Choose a due time before adding a reminder",
			TodoDraft(title = "Call", reminderMinutesBefore = 10).validationError(),
		)
		assertEquals(
			"Choose a due time before adding a reminder",
			TodoDraft(title = "Call", due = "2026-08-25", reminderMinutesBefore = 10).validationError(),
		)
	}

	@Test
	fun `todo payload preserves dependencies and structured due date`() {
		val payload =
			TodoDraft(
				"Call",
				tags = listOf("admin", "calls"),
				due = "2026-08-25 09:30",
				dependencyIds = setOf(4, 2),
				reminderMinutesBefore = 60,
			).payload(8)
		assertEquals("8", payload["id"].toString())
		assertTrue("priority" !in payload)
		assertEquals("[2,4]", payload["dependencyIds"].toString())
		assertEquals("9", (payload["dueAt"] as kotlinx.serialization.json.JsonObject)["hour"].toString())
		assertEquals("60", payload["metadata"]!!.jsonObject["reminderMinutesBefore"].toString())
		assertEquals(ZoneId.systemDefault().id, payload["dueAt"]!!.jsonObject["timeZone"]!!.toString().trim('"'))
		val preservedZone = TodoDraft(title = "Call", due = "2026-08-25 09:30", dueTimeZone = "Europe/London").payload()
		assertEquals("Europe/London", preservedZone["dueAt"]!!.jsonObject["timeZone"]!!.toString().trim('"'))
	}

	@Test
	fun `date-only todos stay date-only while recurring todos carry their complete rule`() {
		val dateOnly = TodoDraft(title = "Renew", due = "2026-08-25").payload()
		assertTrue("hour" !in dateOnly["dueAt"]!!.jsonObject)
		assertTrue("timeZone" !in dateOnly["dueAt"]!!.jsonObject)

		val recurring =
			TodoDraft(
				title = "Renew",
				due = "2026-08-25 09:30",
				recurrence = "monthly",
				recurrenceInterval = 2,
				recurrenceCount = 6,
			).payload()
		val recurrence = recurring["recurrence"]!!.jsonObject
		assertEquals("monthly", recurrence["frequency"].toString().trim('"'))
		assertEquals("2", recurrence["interval"].toString())
		assertEquals("6", recurrence["count"].toString())
	}

	@Test
	fun `advanced recurrence remains intact until the user replaces it`() {
		val advanced =
			buildJsonObject {
				put("@type", "RecurrenceRule")
				put("frequency", "weekly")
				put("firstDayOfWeek", "mo")
			}
		val payload =
			TodoDraft(
				title = "Review",
				due = "2026-08-25 09:30",
				recurrence = "custom",
				originalRecurrence = advanced,
			).payload()

		assertEquals(advanced, payload["recurrence"])
	}

	@Test
	fun `todo drafts round trip through durable storage`() {
		val draft =
			TodoDraft(
				"Call",
				"Bring notes",
				"urgent",
				listOf("work", "phone"),
				"2026-08-25 09:30",
				setOf(4, 2),
				10,
				recurrence = "weekly",
				recurrenceInterval = 2,
				recurrenceCount = 5,
				archived = true,
				tagInput = "unfinished tag",
			)

		assertEquals(draft, parseStoredTodoDraft(storedTodoDraft(draft)))
		assertNull(parseStoredTodoDraft("{broken"))
	}

	@Test
	fun `legacy comma separated tags migrate without changing their order`() {
		val restored = parseStoredTodoDraft("""{"title":"Call","tags":"work, phone, Work"}""")

		assertEquals(listOf("work", "phone"), restored?.tags)
		assertEquals(listOf("work", "phone"), restored?.payload()?.get("tags")?.jsonArray?.map { it.jsonPrimitive.content })
	}

	@Test
	fun `tag selection preserves canonical spelling and first tag semantics`() {
		val existing = listOf("Personal", "Work", "Waiting", "phone")
		val selected = addTodoTag(listOf("Personal"), "work", existing)

		assertEquals(listOf("Personal", "Work"), selected)
		assertEquals(listOf("Work", "Personal"), promoteTodoTag(selected, "Work"))
		assertEquals(listOf("Waiting", "Work"), todoTagSuggestions(existing, listOf("Personal"), "w"))
		assertEquals(selected, addTodoTag(selected, "WORK", existing))
	}

	@Test
	fun `sections exclude archived todos from active work and search useful fields`() {
		val active = todo(1, "Book studio", sortOrder = 20.0)
		val done = todo(2, "Publish notes", sortOrder = 10.0).copy(done = true)
		val archived = todo(3, "Old studio quote", sortOrder = 1.0).copy(archived = true)
		val all = listOf(archived, done, active)

		assertEquals(listOf(1), todoDisplayOrder(all, TodoSection.OPEN).map(TodoRow::id))
		assertEquals(listOf(2), todoDisplayOrder(all, TodoSection.COMPLETED).map(TodoRow::id))
		assertEquals(listOf(3), todoDisplayOrder(all, TodoSection.ARCHIVED).map(TodoRow::id))
		assertEquals(listOf(1), todoDisplayOrder(all, TodoSection.OPEN, "studio").map(TodoRow::id))
		assertTrue(todoDisplayOrder(all, TodoSection.OPEN, "missing").isEmpty())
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
	fun `overview shows one active blocking chain and falls through to the remaining blocker`() {
		val d = todo(4, "D", sortOrder = 0.0)
		val b = todo(2, "B", sortOrder = 1.0, dependencies = listOf(4))
		val a = todo(1, "A", sortOrder = 2.0, dependencies = listOf(2, 3))
		val c = todo(3, "C", sortOrder = 3.0)
		val all = listOf(a, b, c, d)

		val rows = todoOverviewRows(all, TodoSection.OPEN)

		assertEquals(listOf(4, 2, 1, 3), rows.map { it.todo.id })
		assertEquals(
			listOf(
				listOf(4, null, 0, 0),
				listOf(2, 4, 1, 0),
				listOf(1, 2, 2, 1),
				listOf(3, null, 0, 0),
			),
			rows.map { listOf(it.todo.id, it.activeParentId, it.graph.depth, it.graph.hiddenBlockerCount) },
		)

		val fallthrough = todoOverviewRows(all.map { if (it.id == 2 || it.id == 4) it.copy(done = true) else it }, TodoSection.OPEN)

		assertEquals(listOf(3, 1), fallthrough.map { it.todo.id })
		assertEquals(
			listOf(listOf(3, null, 0), listOf(1, 3, 1)),
			fallthrough.map { listOf(it.todo.id, it.activeParentId, it.graph.depth) },
		)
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
	fun `dragging overview rows keeps tasks under their visible blocker`() {
		val parent = todo(1, "Parent", sortOrder = 10.0)
		val firstChild = todo(2, "First child", sortOrder = 20.0, dependencies = listOf(1))
		val secondChild = todo(3, "Second child", sortOrder = 30.0, dependencies = listOf(1))
		val otherParent = todo(4, "Other parent", sortOrder = 40.0)
		val otherChild = todo(5, "Other child", sortOrder = 50.0, dependencies = listOf(4))
		val rows = todoOverviewRows(listOf(parent, firstChild, secondChild, otherParent, otherChild), TodoSection.OPEN)
		val items = rows.map(TodoOverviewRow::todo)
		val byId = items.associateBy(TodoRow::id)
		val activeParentById = rows.associate { it.todo.id to it.activeParentId }

		assertEquals(
			listOf(1, 3, 2, 4, 5),
			moveTodoWithinOverviewGroup(items, 1, 2, byId, activeParentById).map(TodoRow::id),
		)
		assertEquals(
			listOf(4, 1, 2, 3, 5),
			moveTodoWithinOverviewGroup(items, 3, 2, byId, activeParentById).map(TodoRow::id),
		)
		assertSame(items, moveTodoWithinOverviewGroup(items, 2, 4, byId, activeParentById))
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
	fun `rightward drop nests a todo under the row above`() {
		val parent = todo(1, "Parent", sortOrder = 0.0)
		val moved = todo(2, "Moved", sortOrder = 1024.0)
		val sibling = todo(3, "Sibling", sortOrder = 2048.0, dependencies = listOf(1))
		val items = listOf(parent, moved, sibling)
		val byId = items.associateBy(TodoRow::id)
		val activeParentById = mapOf(1 to null, 2 to null, 3 to 1)

		assertEquals(
			TodoDropIntent.Patch(TodoDropPatch(sortOrder = 1024.0, dependencyIds = listOf(1))),
			todoDependencyPatchAfterDrop(items, moved.id, byId, activeParentById, 48f),
		)
		assertNull(todoDependencyPatchAfterDrop(items, moved.id, byId, activeParentById, 8f))
	}

	@Test
	fun `rightward drop rejects dependency cycles`() {
		val moved = todo(1, "Moved", sortOrder = 0.0)
		val parent = todo(2, "Parent", sortOrder = 1024.0, dependencies = listOf(1))
		val items = listOf(parent, moved)
		val byId = items.associateBy(TodoRow::id)
		val activeParentById = mapOf(1 to null, 2 to 1)

		assertEquals(
			TodoDropIntent.Error("Parent already depends on this todo"),
			todoDependencyPatchAfterDrop(items, moved.id, byId, activeParentById, 48f),
		)
	}

	@Test
	fun `drag persistence requires a changed final order`() {
		val first = todo(1, "First", sortOrder = 10.0)
		val second = todo(2, "Second", sortOrder = 20.0)

		assertEquals(false, todoOrderChanged(null, listOf(first, second)))
		assertEquals(false, todoOrderChanged(listOf(1, 2), listOf(first, second)))
		assertEquals(true, todoOrderChanged(listOf(1, 2), listOf(second, first)))
	}

	@Test
	fun `failed drag restores the exact pre-drag order without losing new rows`() {
		val first = todo(1, "First", sortOrder = 10.0)
		val second = todo(2, "Second", sortOrder = 20.0)
		val arrivedDuringDrag = todo(3, "New", sortOrder = 30.0)

		assertEquals(
			listOf(1, 2, 3),
			restoreTodoOrder(listOf(second, arrivedDuringDrag, first), listOf(1, 2)).map(TodoRow::id),
		)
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
