package clara.app.ui.widget

import kotlinx.serialization.json.buildJsonObject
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
				row(3, "Undated", null, priority = "urgent", sortOrder = 1.0),
				row(2, "Tomorrow", """{"year":2026,"month":8,"day":26,"hour":9,"minute":30}""", sortOrder = 3.0),
				row(1, "Overdue", """{"year":2026,"month":8,"day":24}""", sortOrder = 2.0),
				row(4, "Done", """{"year":2026,"month":8,"day":25}""", done = true),
			)

		val items = todoWidgetItems(rows)

		assertEquals(listOf("Undated", "Overdue", "Tomorrow"), items.map { it.title })
		assertEquals("NO DATE", widgetDueLabel(items[0], now, Locale.ENGLISH))
		assertEquals("OVERDUE · Mon 24 Aug", widgetDueLabel(items[1], now, Locale.ENGLISH))
		assertEquals("TOMORROW · 09:30", widgetDueLabel(items[2], now, Locale.ENGLISH))
	}

	private fun row(
		id: Int,
		title: String,
		dueAt: String?,
		priority: String = "normal",
		done: Boolean = false,
		sortOrder: Double = id.toDouble(),
	) =
		buildJsonObject {
			put("id", id)
			put("title", title)
			put("done", done)
			put("priority", priority)
			put("sort_order", sortOrder.toString())
			if (dueAt != null) put("due_at", dueAt)
		}
}
