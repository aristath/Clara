package clara.app.ui.widget

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.add
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import java.time.LocalDateTime
import java.util.Locale

class TodoWidgetModelTest {
	private val now = LocalDateTime.of(2026, 8, 25, 10, 0)

	@Test
	fun `widget excludes completed work and preserves todo order regardless of dates`() {
		val rows =
			listOf(
				row(3, "Undated", null, priority = "urgent", sortOrder = 1.0, tags = listOf("home", "later")),
				row(2, "Tomorrow", """{"year":2026,"month":8,"day":26,"hour":9,"minute":30}""", sortOrder = 3.0),
				row(1, "Overdue", """{"year":2026,"month":8,"day":24}""", sortOrder = 2.0),
				row(4, "Done", """{"year":2026,"month":8,"day":25}""", done = true),
				row(5, "Archived", null, archived = true),
			)

		val items = todoWidgetItems(rows)

		assertEquals(listOf("Undated", "Overdue", "Tomorrow"), items.map { it.title })
		assertEquals("NO DATE", widgetDueLabel(items[0], now, Locale.ENGLISH))
		assertEquals("home", items[0].mainTag)
		assertEquals("OVERDUE · Mon 24 Aug", widgetDueLabel(items[1], now, Locale.ENGLISH))
		assertEquals("TOMORROW · 09:30", widgetDueLabel(items[2], now, Locale.ENGLISH))
	}

	@Test
	fun `widget puts actionable work first and marks blocked items`() {
		val rows =
			listOf(
				row(2, "Blocked first", null, sortOrder = 0.0, dependencyIds = listOf(1)),
				row(1, "Prerequisite", null, sortOrder = 1.0),
				row(3, "Independent", null, sortOrder = 2.0),
			)

		val items = todoWidgetItems(rows)

		assertEquals(listOf("Prerequisite", "Independent", "Blocked first"), items.map { it.title })
		assertEquals(listOf(false, false, true), items.map { it.blocked })
	}

	private fun row(
		id: Int,
		title: String,
		dueAt: String?,
		priority: String = "normal",
		done: Boolean = false,
		archived: Boolean = false,
		sortOrder: Double = id.toDouble(),
		dependencyIds: List<Int> = emptyList(),
		tags: List<String> = emptyList(),
	) =
		buildJsonObject {
			put("id", id)
			put("title", title)
			put("done", done)
			if (archived) put("archived_at", 1)
			put("priority", priority)
			put("sort_order", sortOrder.toString())
			put("dependency_ids", buildJsonArray { dependencyIds.forEach(::add) })
			put("tags", buildJsonArray { tags.forEach(::add) })
			if (dueAt != null) put("due_at", dueAt)
		}
}
