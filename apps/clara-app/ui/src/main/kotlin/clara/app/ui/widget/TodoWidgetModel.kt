package clara.app.ui.widget

import clara.app.ui.model.bool
import clara.app.ui.model.arrayValue
import clara.app.ui.model.int
import clara.app.ui.model.long
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

data class TodoWidgetItem(
	val id: Int,
	val title: String,
	val due: LocalDateTime?,
	val allDay: Boolean,
	val sortOrder: Double,
	val blocked: Boolean,
	val mainTag: String?,
)

internal fun todoWidgetItems(
	rows: List<JsonObject>,
): List<TodoWidgetItem> {
	val doneById = rows.mapNotNull { row -> row.int("id")?.let { it to (row.bool("done") == true) } }.toMap()
	return rows.mapNotNull { row ->
		if (row.bool("done") == true) return@mapNotNull null
		if (row.long("archived_at", "archivedAt") != null || row.bool("archived") == true) return@mapNotNull null
		val id = row.int("id") ?: return@mapNotNull null
		val dueParts = row.objectValue("due_at", "dueAt")
		val due =
			dueParts?.let {
				runCatching {
					LocalDateTime.of(
						it.int("year") ?: return@let null,
						it.int("month") ?: return@let null,
						it.int("day") ?: return@let null,
						it.int("hour") ?: 0,
						it.int("minute") ?: 0,
					)
				}.getOrNull()
			}
		TodoWidgetItem(
			id = id,
			title = row.string("title") ?: "Untitled",
			due = due,
			allDay = dueParts != null && dueParts.int("hour") == null,
			sortOrder = row.string("sort_order", "sortOrder")?.toDoubleOrNull() ?: id.toDouble(),
			blocked =
				row.arrayValue("dependency_ids", "dependencyIds")
					?.mapNotNull { (it as? JsonPrimitive)?.intOrNull }
					.orEmpty()
					.any { doneById[it] != true },
			mainTag =
				row.arrayValue("tags")
					?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) }
					?.firstOrNull(),
		)
	}.sortedWith(compareBy<TodoWidgetItem> { it.blocked }.thenBy { it.sortOrder }.thenBy { it.id })
}

internal fun widgetDueLabel(
	item: TodoWidgetItem,
	now: LocalDateTime = LocalDateTime.now(),
	locale: Locale = Locale.getDefault(),
): String {
	val due = item.due
	if (due == null) return "NO DATE"
	val date = due.toLocalDate()
	val today = now.toLocalDate()
	val time = if (item.allDay) "" else " · ${due.format(DateTimeFormatter.ofPattern("HH:mm", locale))}"
	return when {
		date < today -> "OVERDUE · ${date.format(DateTimeFormatter.ofPattern("EEE d MMM", locale))}"
		date == today -> "TODAY$time"
		date == today.plusDays(1) -> "TOMORROW$time"
		date.year == today.year -> date.format(DateTimeFormatter.ofPattern("EEE d MMM", locale)).uppercase(locale) + time
		else -> date.format(DateTimeFormatter.ofPattern("d MMM yyyy", locale)).uppercase(locale) + time
	}
}
