package clara.app.ui.screens

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.content.Context
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.InputChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.system.notifications.ReminderScheduler
import clara.app.ui.components.QuietTab
import clara.app.ui.design.LocalCatppuccinColors
import clara.app.ui.design.todoTagColors
import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.int
import clara.app.ui.model.long
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import sh.calvin.reorderable.DragGestureDetector
import sh.calvin.reorderable.ReorderableItem
import sh.calvin.reorderable.rememberReorderableLazyListState
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class TodoRow(
	val id: Int,
	val title: String,
	val description: String,
	val done: Boolean,
	val priority: String,
	val tags: List<String>,
	val dependencies: List<Int>,
	val due: String?,
	val sortOrder: Double,
	val reminderMinutesBefore: Int?,
	val metadata: JsonObject,
	val archived: Boolean = false,
	val recurrence: JsonObject? = null,
	val dueTimeZone: String? = null,
)

data class TodoDraft(
	val title: String = "",
	val description: String = "",
	val priority: String = "normal",
	val tags: List<String> = emptyList(),
	val due: String = "",
	val dependencyIds: Set<Int> = emptySet(),
	val reminderMinutesBefore: Int? = null,
	val metadata: JsonObject = JsonObject(emptyMap()),
	val recurrence: String = "none",
	val recurrenceInterval: Int = 1,
	val recurrenceCount: Int? = null,
	val originalRecurrence: JsonObject? = null,
	val archived: Boolean = false,
	val dueTimeZone: String? = null,
	val tagInput: String = "",
) {
	fun validationError(): String? =
		when {
			title.isBlank() -> "A title is required"
			due.isNotBlank() && parseTodoDue(due) == null -> "Choose a valid due date and time"
			reminderMinutesBefore != null && parseTodoDue(due)?.time == null -> "Choose a due time before adding a reminder"
			recurrence != "none" && due.isBlank() -> "Choose a due date before making this repeat"
			recurrence !in recurrenceChoices.map { it.first } && !(recurrence == "custom" && originalRecurrence != null) ->
				"Choose a supported repeat frequency"
			recurrence !in setOf("none", "custom") && recurrenceInterval < 1 -> "Repeat interval must be positive"
			recurrence !in setOf("none", "custom") && recurrenceCount != null && recurrenceCount < 1 ->
				"Repeat count must be positive"
			else -> null
		}

	fun payload(id: Int? = null): JsonObject =
		buildJsonObject {
			if (id != null) put("id", id)
			put("title", title.trim())
			put("description", description.trim())
			put(
				"tags",
				buildJsonArray {
					normalizeTodoTags(tags).forEach { add(JsonPrimitive(it)) }
				},
			)
			put("dependencyIds", buildJsonArray { dependencyIds.sorted().forEach { add(JsonPrimitive(it)) } })
			parseTodoDue(due)?.let { dueValue ->
				putJsonObject("dueAt") {
					put("year", dueValue.date.year)
					put("month", dueValue.date.monthValue)
					put("day", dueValue.date.dayOfMonth)
					dueValue.time?.let { time ->
						put("hour", time.hour)
						put("minute", time.minute)
						put("timeZone", dueTimeZone ?: ZoneId.systemDefault().id)
					}
				}
			}
			if (due.isBlank()) put("dueAt", kotlinx.serialization.json.JsonNull)
			put("archived", archived)
			put("recurrence", recurrencePayload())
			put(
				"metadata",
				JsonObject(
					metadata
						.filterKeys { it != "reminderMinutesBefore" }
						.plus(
							reminderMinutesBefore?.let { mapOf("reminderMinutesBefore" to JsonPrimitive(it)) }
								?: emptyMap(),
						),
				),
			)
		}

	private fun recurrencePayload(): kotlinx.serialization.json.JsonElement {
		if (recurrence == "none") return kotlinx.serialization.json.JsonNull
		if (recurrence == "custom") return originalRecurrence ?: kotlinx.serialization.json.JsonNull
		val values =
			originalRecurrence
				?.takeIf { it.string("frequency") == recurrence }
				?.toMutableMap()
				?: mutableMapOf()
		values["@type"] = JsonPrimitive("RecurrenceRule")
		values["frequency"] = JsonPrimitive(recurrence)
		if (recurrenceInterval == 1) values.remove("interval") else values["interval"] = JsonPrimitive(recurrenceInterval)
		if (recurrenceCount == null) values.remove("count") else values["count"] = JsonPrimitive(recurrenceCount)
		return JsonObject(values)
	}
}

private val todoDateFormat = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")
private val todoDateOnlyFormat = DateTimeFormatter.ISO_LOCAL_DATE

data class TodoDue(val date: LocalDate, val time: LocalTime?)

fun parseTodoDue(value: String): TodoDue? =
	value.trim().takeIf(String::isNotEmpty)?.let { input ->
		runCatching {
			if (' ' in input) {
				LocalDateTime.parse(input, todoDateFormat).let { TodoDue(it.toLocalDate(), it.toLocalTime()) }
			} else {
				TodoDue(LocalDate.parse(input, todoDateOnlyFormat), null)
			}
		}.getOrNull()
	}

fun parseDateTime(value: String): LocalDateTime? =
	parseTodoDue(value)?.let { LocalDateTime.of(it.date, it.time ?: LocalTime.MIDNIGHT) }

private fun todoRows(rows: List<JsonObject>): List<TodoRow> =
	rows
		.mapNotNull { row ->
			val id = row.int("id") ?: return@mapNotNull null
			val due = row.objectValue("due_at", "dueAt")
			val metadata = row.objectValue("metadata") ?: JsonObject(emptyMap())
			val recurrence = row.objectValue("recurrence")
			TodoRow(
				id = id,
				title = row.string("title") ?: "Untitled",
				description = row.string("description").orEmpty(),
				done = row.bool("done") ?: false,
				priority = row.string("priority") ?: "normal",
				tags = row.arrayValue("tags")?.mapNotNull { (it as? JsonPrimitive)?.content }.orEmpty(),
				dependencies = row.arrayValue("dependencies", "dependencyIds")?.mapNotNull { (it as? JsonPrimitive)?.intOrNull }.orEmpty(),
				due =
					due?.let {
						val year = it.int("year") ?: return@let null
						val month = it.int("month") ?: return@let null
						val day = it.int("day") ?: return@let null
						val date = LocalDate.of(year, month, day)
						val hour = it.int("hour")
						if (hour == null && it.int("minute") == null) {
							date.format(todoDateOnlyFormat)
						} else {
							LocalDateTime.of(date, LocalTime.of(hour ?: 0, it.int("minute") ?: 0)).format(todoDateFormat)
						}
					},
				sortOrder = row.string("sort_order", "sortOrder")?.toDoubleOrNull() ?: id.toDouble(),
				reminderMinutesBefore = metadata.int("reminderMinutesBefore"),
				metadata = metadata,
				archived = row.long("archived_at", "archivedAt") != null || row.bool("archived") == true,
				recurrence = recurrence,
				dueTimeZone = due?.string("timeZone"),
			)
		}
		.sortedWith(compareBy<TodoRow> { it.sortOrder }.thenBy { it.id })

internal fun isTodoBlocked(todo: TodoRow, todosById: Map<Int, TodoRow>): Boolean =
	!todo.done && todo.dependencies.any { todosById[it]?.done != true }

internal fun todoDisplayOrder(all: List<TodoRow>, completed: Boolean): List<TodoRow> {
	val section = if (completed) TodoSection.COMPLETED else TodoSection.OPEN
	return todoDisplayOrder(all, section)
}

internal enum class TodoSection { OPEN, COMPLETED, ARCHIVED }

internal fun todoDisplayOrder(all: List<TodoRow>, section: TodoSection, query: String = ""): List<TodoRow> {
	val todosById = all.associateBy(TodoRow::id)
	val base =
		all
		.filter {
			when (section) {
				TodoSection.OPEN -> !it.archived && !it.done
				TodoSection.COMPLETED -> !it.archived && it.done
				TodoSection.ARCHIVED -> it.archived
			}
		}
		.filter { todoMatchesSearch(it, query) }
		.sortedWith(
			compareBy<TodoRow> { if (section == TodoSection.OPEN && isTodoBlocked(it, todosById)) 1 else 0 }
				.thenBy(TodoRow::sortOrder)
				.thenBy(TodoRow::id),
		)
	if (section != TodoSection.OPEN) return base
	return todoOverviewRows(all, section, query).map(TodoOverviewRow::todo)
}

data class TodoOverviewGraph(
	val depth: Int,
	val hasParent: Boolean,
	val hasChildren: Boolean,
	val hiddenBlockerCount: Int,
)

data class TodoOverviewRow(
	val todo: TodoRow,
	val activeParentId: Int?,
	val graph: TodoOverviewGraph,
)

private fun incompleteDependencyIds(todo: TodoRow, todosById: Map<Int, TodoRow>): List<Int> =
	todo.dependencies.filter { todosById[it]?.done != true }

private fun activeDependencyParent(
	todo: TodoRow,
	todosById: Map<Int, TodoRow>,
	candidateIds: Set<Int>,
	baseIndex: Map<Int, Int>,
	depthMemo: MutableMap<Int, Int> = mutableMapOf(),
): Int? {
	val candidates = incompleteDependencyIds(todo, todosById).filter(candidateIds::contains)
	return candidates
		.map { id -> id to activeDependencyDepth(id, todosById, candidateIds, baseIndex, depthMemo) }
		.sortedWith(compareByDescending<Pair<Int, Int>> { it.second }.thenBy { baseIndex[it.first] ?: 0 }.thenBy { it.first })
		.firstOrNull()
		?.first
}

private fun activeDependencyDepth(
	id: Int,
	todosById: Map<Int, TodoRow>,
	candidateIds: Set<Int>,
	baseIndex: Map<Int, Int>,
	depthMemo: MutableMap<Int, Int>,
): Int {
	depthMemo[id]?.let { return it }
	val todo = todosById[id] ?: return 0
	val parent = activeDependencyParent(todo, todosById, candidateIds, baseIndex, depthMemo)
	val depth = parent?.let { 1 + activeDependencyDepth(it, todosById, candidateIds, baseIndex, depthMemo) } ?: 0
	depthMemo[id] = depth
	return depth
}

internal fun todoOverviewRows(all: List<TodoRow>, section: TodoSection, query: String = ""): List<TodoOverviewRow> {
	val todosById = all.associateBy(TodoRow::id)
	val base =
		all
			.filter {
				when (section) {
					TodoSection.OPEN -> !it.archived && !it.done
					TodoSection.COMPLETED -> !it.archived && it.done
					TodoSection.ARCHIVED -> it.archived
				}
			}
			.filter { todoMatchesSearch(it, query) }
			.sortedWith(
				compareBy<TodoRow> { if (section == TodoSection.OPEN && isTodoBlocked(it, todosById)) 1 else 0 }
					.thenBy(TodoRow::sortOrder)
					.thenBy(TodoRow::id),
			)
	if (section != TodoSection.OPEN) {
		return base.map {
			TodoOverviewRow(it, null, TodoOverviewGraph(depth = 0, hasParent = false, hasChildren = false, hiddenBlockerCount = 0))
		}
	}
	val candidateIds = base.mapTo(mutableSetOf(), TodoRow::id)
	val baseIndex = base.mapIndexed { index, todo -> todo.id to index }.toMap()
	val depthMemo = mutableMapOf<Int, Int>()
	val parentById =
		base.associate { todo ->
			todo.id to activeDependencyParent(todo, todosById, candidateIds, baseIndex, depthMemo)
		}
	val childrenByParent =
		base
			.mapNotNull { todo -> parentById[todo.id]?.let { parent -> parent to todo } }
			.groupBy({ it.first }, { it.second })
			.mapValues { (_, children) -> children.sortedWith(compareBy<TodoRow> { baseIndex[it.id] ?: 0 }.thenBy(TodoRow::id)) }
	val rows = mutableListOf<TodoOverviewRow>()
	val emitted = mutableSetOf<Int>()
	fun append(todo: TodoRow, depth: Int) {
		if (!emitted.add(todo.id)) return
		val parentId = parentById[todo.id]
		val children = childrenByParent[todo.id].orEmpty()
		val hiddenBlockerCount = (incompleteDependencyIds(todo, todosById).size - if (parentId == null) 0 else 1).coerceAtLeast(0)
		rows +=
			TodoOverviewRow(
				todo = todo,
				activeParentId = parentId,
				graph =
					TodoOverviewGraph(
						depth = depth,
						hasParent = parentId != null,
						hasChildren = children.isNotEmpty(),
						hiddenBlockerCount = hiddenBlockerCount,
					),
			)
		children.forEach { append(it, depth + 1) }
	}
	base.filter { parentById[it.id] == null }.forEach { append(it, 0) }
	base.forEach { append(it, 0) }
	return rows
}

internal fun todoMatchesSearch(todo: TodoRow, query: String): Boolean {
	val needle = query.trim().lowercase()
	if (needle.isEmpty()) return true
	return listOf(todo.title, todo.description, todo.tags.joinToString(" "), todo.due.orEmpty())
		.joinToString(" ")
		.lowercase()
		.contains(needle)
}

internal fun moveTodoWithinAvailability(
	items: List<TodoRow>,
	fromIndex: Int,
	toIndex: Int,
	todosById: Map<Int, TodoRow>,
): List<TodoRow> {
	if (fromIndex !in items.indices || toIndex !in items.indices || fromIndex == toIndex) return items
	if (isTodoBlocked(items[fromIndex], todosById) != isTodoBlocked(items[toIndex], todosById)) return items
	return items.toMutableList().apply { add(toIndex, removeAt(fromIndex)) }
}

internal fun moveTodoWithinOverviewGroup(
	items: List<TodoRow>,
	fromIndex: Int,
	toIndex: Int,
	todosById: Map<Int, TodoRow>,
	activeParentByTodoId: Map<Int, Int?>,
): List<TodoRow> {
	if (fromIndex !in items.indices || toIndex !in items.indices || fromIndex == toIndex) return items
	val adjustedToIndex = overviewMoveTargetIndex(items, fromIndex, toIndex, activeParentByTodoId) ?: return items
	if (isTodoBlocked(items[fromIndex], todosById) != isTodoBlocked(items[adjustedToIndex], todosById)) return items
	if (adjustedToIndex == fromIndex) return items
	return items.toMutableList().apply { add(adjustedToIndex, removeAt(fromIndex)) }
}

private fun overviewMoveTargetIndex(
	items: List<TodoRow>,
	fromIndex: Int,
	toIndex: Int,
	activeParentByTodoId: Map<Int, Int?>,
): Int? {
	val fromParent = activeParentByTodoId[items[fromIndex].id]
	val toParent = activeParentByTodoId[items[toIndex].id]
	if (fromParent == toParent) return toIndex
	if (fromParent != null || toParent == null) return null
	val parentIndex = items.indexOfFirst { it.id == toParent }
	if (parentIndex < 0) return null
	if (toIndex < fromIndex) return parentIndex
	val afterChildren = (parentIndex + 1..items.lastIndex).firstOrNull { activeParentByTodoId[items[it].id] != toParent }
	return (afterChildren ?: items.size) - 1
}

internal fun sortOrderAfterDrop(
	items: List<TodoRow>,
	movedId: Int,
	todosById: Map<Int, TodoRow>,
): Double? {
	val moved = items.firstOrNull { it.id == movedId } ?: return null
	val blocked = isTodoBlocked(moved, todosById)
	val section = items.filter { isTodoBlocked(it, todosById) == blocked }
	val index = section.indexOfFirst { it.id == movedId }
	if (index < 0) return null
	val previous = section.getOrNull(index - 1)?.sortOrder
	val next = section.getOrNull(index + 1)?.sortOrder
	return when {
		previous == null && next == null -> moved.sortOrder
		previous == null -> next!! - SORT_ORDER_STEP
		next == null -> previous + SORT_ORDER_STEP
		else -> previous + (next - previous) / 2.0
	}
}

internal data class TodoDropPatch(val sortOrder: Double, val dependencyIds: List<Int>? = null)

internal sealed interface TodoDropIntent {
	data class Patch(val patch: TodoDropPatch) : TodoDropIntent
	data class Error(val message: String) : TodoDropIntent
}

private fun dependencyGraph(todos: Iterable<TodoRow>): Map<Int, Set<Int>> =
	todos.associate { it.id to it.dependencies.toSet() }

internal fun reachesDependency(graph: Map<Int, Set<Int>>, fromId: Int, targetId: Int): Boolean {
	val seen = mutableSetOf<Int>()
	fun visit(id: Int): Boolean {
		if (!seen.add(id)) return false
		val dependencies = graph[id].orEmpty()
		if (targetId in dependencies) return true
		return dependencies.any(::visit)
	}
	return visit(fromId)
}

private fun dependencyIdsWithParent(todo: TodoRow, parentId: Int): List<Int> =
	if (parentId in todo.dependencies) todo.dependencies else todo.dependencies + parentId

internal fun sortOrderWithinParent(
	items: List<TodoRow>,
	movedId: Int,
	parentId: Int,
	activeParentByTodoId: Map<Int, Int?>,
): Double? {
	val moved = items.firstOrNull { it.id == movedId } ?: return null
	val siblings =
		items.filter { todo ->
			(if (todo.id == movedId) parentId else activeParentByTodoId[todo.id]) == parentId
		}
	val index = siblings.indexOfFirst { it.id == movedId }
	if (index < 0) return null
	val previous = siblings.getOrNull(index - 1)?.sortOrder
	val next = siblings.getOrNull(index + 1)?.sortOrder
	return when {
		previous == null && next == null -> moved.sortOrder
		previous == null -> next!! - SORT_ORDER_STEP
		next == null -> previous + SORT_ORDER_STEP
		else -> previous + (next - previous) / 2.0
	}
}

internal fun todoDependencyPatchAfterDrop(
	items: List<TodoRow>,
	movedId: Int,
	todosById: Map<Int, TodoRow>,
	activeParentByTodoId: Map<Int, Int?>,
	horizontalDelta: Float,
): TodoDropIntent? {
	if (horizontalDelta < TODO_NEST_THRESHOLD_PX) return null
	val movedIndex = items.indexOfFirst { it.id == movedId }
	val moved = todosById[movedId]
	val parent = if (movedIndex > 0) items[movedIndex - 1] else null
	if (moved == null || parent == null) return TodoDropIntent.Error("Drop a task below another task before nesting it")
	if (parent.id == moved.id) return null
	if (reachesDependency(dependencyGraph(todosById.values), parent.id, moved.id)) {
		return TodoDropIntent.Error("${parent.title} already depends on this todo")
	}
	val dependencyIds = dependencyIdsWithParent(moved, parent.id)
	val sortOrder = sortOrderWithinParent(items, moved.id, parent.id, activeParentByTodoId) ?: return null
	val patch =
		TodoDropPatch(
			sortOrder = sortOrder,
			dependencyIds = if (dependencyIds.size != moved.dependencies.size) dependencyIds else null,
		)
	return if (patch.dependencyIds != null || patch.sortOrder != moved.sortOrder) TodoDropIntent.Patch(patch) else null
}

internal fun todoOrderChanged(initialIds: List<Int>?, items: List<TodoRow>): Boolean =
	initialIds != null && initialIds != items.map(TodoRow::id)

private data class TodoDragSession(
	val initialIds: List<Int>,
	val todosById: Map<Int, TodoRow>,
	val activeParentByTodoId: Map<Int, Int?>,
)

@Composable
private fun rememberTodoDragGestureDetector(onDragDeltaX: (Float) -> Unit): DragGestureDetector {
	val latestOnDragDeltaX by rememberUpdatedState(onDragDeltaX)
	return remember {
		object : DragGestureDetector {
			override suspend fun PointerInputScope.detect(
				onDragStart: (Offset) -> Unit,
				onDragEnd: () -> Unit,
				onDragCancel: () -> Unit,
				onDrag: (PointerInputChange, Offset) -> Unit,
			) {
				detectDragGesturesAfterLongPress(
					onDragStart = onDragStart,
					onDragEnd = onDragEnd,
					onDragCancel = onDragCancel,
					onDrag = { change, dragAmount ->
						latestOnDragDeltaX(dragAmount.x)
						onDrag(change, dragAmount)
					},
				)
			}
		}
	}
}

@Composable
fun TodosScreen(
	repository: ClaraRepository,
	initialTodoId: Int? = null,
	initialCreateRequest: String? = null,
	initialCreateTitle: String? = null,
	initialCreateDescription: String? = null,
	requestReminderAccess: (android.content.Context) -> Unit = ReminderScheduler::requestExactAlarmAccess,
	pickDate: (Context, LocalDate?, (LocalDate) -> Unit) -> Unit = ::showScheduleDatePicker,
	pickTime: (Context, LocalTime?, (LocalTime) -> Unit) -> Unit = ::showScheduleTimePicker,
) {
	val context = LocalContext.current
	val actionScope = rememberCoroutineScope()
	val flow = remember(repository) { repository.observeRows("todos") }
	val rawRows by flow.collectAsState(initial = emptyList())
	val all = remember(rawRows) { todoRows(rawRows) }
	val existingTags = remember(all) { normalizeTodoTags(all.flatMap(TodoRow::tags)) }
	val todosById = remember(all) { all.associateBy(TodoRow::id) }
	var section by rememberSaveable { mutableStateOf(TodoSection.OPEN) }
	var searchVisible by rememberSaveable { mutableStateOf(false) }
	var searchQuery by rememberSaveable { mutableStateOf("") }
	var editorTarget by remember(repository) { mutableStateOf("") }
	LaunchedEffect(repository) { editorTarget = repository.loadDraft(ACTIVE_TODO_EDITOR_KEY).orEmpty() }
	var initialTargetHandled by rememberSaveable(initialTodoId) { mutableStateOf(false) }
	var initialCreateHandled by rememberSaveable(initialCreateRequest) { mutableStateOf(false) }
	var deleting by remember { mutableStateOf<TodoRow?>(null) }
	var actionError by remember { mutableStateOf<String?>(null) }
	val canonicalOverviewRows = remember(all, section, searchQuery) { todoOverviewRows(all, section, searchQuery) }
	val graphByTodoId = remember(canonicalOverviewRows) { canonicalOverviewRows.associate { it.todo.id to it.graph } }
	val activeParentByTodoId = remember(canonicalOverviewRows) { canonicalOverviewRows.associate { it.todo.id to it.activeParentId } }
	val canonicalVisible = remember(canonicalOverviewRows) { canonicalOverviewRows.map(TodoOverviewRow::todo) }
	var visible by remember(section, searchQuery) { mutableStateOf(canonicalVisible) }
	val latestVisible by rememberUpdatedState(visible)
	val latestCanonicalVisible by rememberUpdatedState(canonicalVisible)
	var dragSession by remember { mutableStateOf<TodoDragSession?>(null) }
	var dragHorizontalOffsetPx by remember { mutableStateOf(0f) }
	var dragCurrentHorizontalOffsetPx by remember { mutableStateOf(0f) }
	var dropInFlight by remember { mutableStateOf(false) }
	var optimisticOrder by remember { mutableStateOf<List<Int>?>(null) }
	val listState = rememberLazyListState()
	val haptic = LocalHapticFeedback.current
	val viewConfiguration = LocalViewConfiguration.current
	val todoDragViewConfiguration =
		remember(viewConfiguration) {
			object : androidx.compose.ui.platform.ViewConfiguration by viewConfiguration {
				override val longPressTimeoutMillis = TODO_DRAG_LONG_PRESS_MS
			}
		}
	val reorderState =
		rememberReorderableLazyListState(listState) { from, to ->
			val session = dragSession
			val moved =
				moveTodoWithinOverviewGroup(
					visible,
					from.index,
					to.index,
					session?.todosById ?: todosById,
					session?.activeParentByTodoId ?: activeParentByTodoId,
				)
			if (moved !== visible) {
				visible = moved
				haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
			}
		}
	val dragGestureDetector =
		rememberTodoDragGestureDetector { deltaX ->
			dragCurrentHorizontalOffsetPx += deltaX
			dragHorizontalOffsetPx = dragCurrentHorizontalOffsetPx.coerceAtLeast(0f)
		}
	LaunchedEffect(canonicalVisible, dragSession, dropInFlight, optimisticOrder) {
		if (dragSession != null || dropInFlight) return@LaunchedEffect
		val desired = optimisticOrder
		if (desired == null) {
			visible = canonicalVisible
		} else if (canonicalReflectsTodoOrder(canonicalVisible, desired)) {
			optimisticOrder = null
			visible = canonicalVisible
		} else {
			visible = restoreTodoOrder(canonicalVisible, desired)
		}
	}
	val editing = editorTarget.toIntOrNull()?.let { id -> all.firstOrNull { it.id == id } }
	val creating = editorTarget == NEW_TODO_TARGET || editorTarget.startsWith("$NEW_TODO_TARGET:")
	suspend fun persistDraft(key: String, value: String?, message: String): Boolean {
		val saved = repository.replaceDrafts(mapOf(key to value)).isSuccess
		if (saved) actionError = null else actionError = message
		return saved
	}
	suspend fun openEditor(target: String): Boolean {
		if (!persistDraft(ACTIVE_TODO_EDITOR_KEY, target, "Couldn’t open the todo editor safely. Free storage and try again.")) return false
		editorTarget = target
		return true
	}
	suspend fun closeEditor(draftKey: String, draftValue: String): Boolean {
		if (repository.replaceDrafts(mapOf(draftKey to draftValue, ACTIVE_TODO_EDITOR_KEY to null)).isFailure) {
			actionError = "Couldn’t save and close this todo draft safely. Free storage and try again."
			return false
		}
		actionError = null
		editorTarget = ""
		return true
	}
	suspend fun discardEditorDraft(draftKey: String, failureMessage: String): Boolean {
		if (repository.replaceDrafts(mapOf(draftKey to null, ACTIVE_TODO_EDITOR_KEY to null)).isFailure) {
			actionError = failureMessage
			return false
		}
		actionError = null
		editorTarget = ""
		return true
	}
	LaunchedEffect(initialTodoId, all) {
		if (initialTargetHandled) return@LaunchedEffect
		all.firstOrNull { it.id == initialTodoId }?.let {
			section = if (it.archived) TodoSection.ARCHIVED else if (it.done) TodoSection.COMPLETED else TodoSection.OPEN
			if (openEditor(it.id.toString())) initialTargetHandled = true
		}
	}
	LaunchedEffect(initialCreateRequest) {
		if (!initialCreateHandled && initialCreateRequest != null) {
			section = TodoSection.OPEN
			if (openEditor("$NEW_TODO_TARGET:$initialCreateRequest")) initialCreateHandled = true
		}
	}

	Box(Modifier.fillMaxSize()) {
		Column(Modifier.fillMaxSize()) {
			Row(
				Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp),
				horizontalArrangement = Arrangement.spacedBy(4.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				QuietTab(selected = section == TodoSection.OPEN, label = "Open", onClick = { section = TodoSection.OPEN })
				QuietTab(selected = section == TodoSection.COMPLETED, label = "Completed", onClick = { section = TodoSection.COMPLETED })
				QuietTab(selected = section == TodoSection.ARCHIVED, label = "Archived", onClick = { section = TodoSection.ARCHIVED })
				Spacer(Modifier.weight(1f))
				IconButton(onClick = { searchVisible = !searchVisible; if (!searchVisible) searchQuery = "" }) {
					Icon(if (searchVisible) Icons.Outlined.Close else Icons.Outlined.Search, contentDescription = if (searchVisible) "Close todo search" else "Search todos")
				}
			}
			if (searchVisible) {
				OutlinedTextField(
					value = searchQuery,
					onValueChange = { searchQuery = it },
					placeholder = { Text("Search todos") },
					singleLine = true,
					modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp).testTag("Todo search"),
				)
			}
			if (!creating && editing == null && deleting == null) {
				actionError?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) }
			}
			if (visible.isEmpty()) {
				Box(
					Modifier.weight(1f).fillMaxWidth(),
					contentAlignment = Alignment.Center,
				) {
					Text(
						when {
							searchQuery.isNotBlank() -> "No matching todos"
							section == TodoSection.COMPLETED -> "Nothing completed yet"
							section == TodoSection.ARCHIVED -> "Nothing archived"
							else -> "Nothing is asking for you"
						},
						style = MaterialTheme.typography.bodyLarge,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
			} else {
				CompositionLocalProvider(LocalViewConfiguration provides todoDragViewConfiguration) {
					LazyColumn(
						modifier = Modifier.weight(1f).padding(horizontal = 12.dp).testTag("Todo list"),
						state = listState,
					) {
						items(visible, key = { it.id }) { todo ->
							ReorderableItem(reorderState, key = todo.id) { isDragging ->
								fun moveBy(direction: Int): Boolean {
									val from = visible.indexOfFirst { it.id == todo.id }
									val moved =
										moveTodoWithinOverviewGroup(
											visible,
											from,
											from + direction,
											todosById,
											activeParentByTodoId,
										)
									if (moved === visible) return false
									val prior = visible
									visible = moved
									actionScope.launch {
										if (persistTodoOrder(repository, moved, todo.id, todosById)) {
											actionError = null
										} else {
											visible = prior
											actionError = "Couldn’t save the new todo order locally. Try again."
										}
									}
									return true
								}
								TodoRowItem(
									todo = todo,
									graph =
										graphByTodoId[todo.id]
											?: TodoOverviewGraph(depth = 0, hasParent = false, hasChildren = false, hiddenBlockerCount = 0),
									blockedBy =
										todo.dependencies.mapNotNull { dependency ->
											val item = todosById[dependency]
											when {
												item == null -> "#$dependency"
												item.done -> null
												else -> item.title
											}
										},
									isDragging = isDragging,
									onDone = {
										actionScope.launch {
											if (repository.mutate("todo.update", buildJsonObject { put("id", todo.id); put("done", !todo.done) }).isSuccess) {
												actionError = null
											} else {
												actionError = "Couldn’t save the todo change locally. Try again."
											}
										}
									},
									onEdit = { actionScope.launch { openEditor(todo.id.toString()) } },
									onDelete = { actionError = null; deleting = todo },
									onMoveEarlier = { moveBy(-1) },
									onMoveLater = { moveBy(1) },
									modifier =
										if (section == TodoSection.OPEN && searchQuery.isBlank() && !dropInFlight) {
											Modifier
												.draggableHandle(
													dragGestureDetector = dragGestureDetector,
													onDragStarted = {
														dragHorizontalOffsetPx = 0f
														dragCurrentHorizontalOffsetPx = 0f
														dragSession =
															TodoDragSession(
																latestVisible.map(TodoRow::id),
																todosById,
																activeParentByTodoId,
															)
														haptic.performHapticFeedback(HapticFeedbackType.LongPress)
													},
													onDragStopped = {
														haptic.performHapticFeedback(HapticFeedbackType.LongPress)
														val session = dragSession
														val dropped = latestVisible
														if (session == null) {
															visible = latestCanonicalVisible
															dragSession = null
															return@draggableHandle
														}
														val dependencyIntent =
															todoDependencyPatchAfterDrop(
																dropped,
																todo.id,
																session.todosById,
																session.activeParentByTodoId,
																dragHorizontalOffsetPx,
															)
														if (dependencyIntent is TodoDropIntent.Error) {
															visible = restoreTodoOrder(latestCanonicalVisible, session.initialIds)
															dragSession = null
															actionError = dependencyIntent.message
															return@draggableHandle
														}
														if (dependencyIntent == null && !todoOrderChanged(session.initialIds, dropped)) {
															visible = latestCanonicalVisible
															dragSession = null
															return@draggableHandle
														}
														dropInFlight = true
														dragSession = null
														actionScope.launch {
															val persisted =
																when (dependencyIntent) {
																	is TodoDropIntent.Patch ->
																		persistTodoDropPatch(repository, todo.id, dependencyIntent.patch)
																	null -> persistTodoOrder(repository, dropped, todo.id, session.todosById)
																	is TodoDropIntent.Error -> false
																}
															if (persisted) {
																actionError = null
																optimisticOrder = dropped.map(TodoRow::id)
																val fresh = todoRows(repository.rows("todos"))
																visible =
																	restoreTodoOrder(
																		todoDisplayOrder(fresh, section, searchQuery),
																		dropped.map(TodoRow::id),
																	)
															} else {
																optimisticOrder = null
																visible = restoreTodoOrder(latestCanonicalVisible, session.initialIds)
																actionError = "Couldn’t save the new todo order locally. Try again."
															}
															dropInFlight = false
														}
													},
												)
										} else {
											Modifier.animateItem()
										},
									allowReorder = section == TodoSection.OPEN && searchQuery.isBlank(),
									allowCompletion = section != TodoSection.ARCHIVED,
								)
							}
						}
						item { Spacer(Modifier.padding(bottom = 72.dp)) }
					}
				}
			}
		}
		SmallFloatingActionButton(
			onClick = { actionScope.launch { openEditor(NEW_TODO_TARGET) } },
			modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp),
		) { Icon(Icons.Outlined.Add, contentDescription = "Add todo") }
	}

	if (creating || editing != null) {
		val todo = editing
		val draftKey = todoDraftKey(todo?.id, editorTarget)
		var initial by remember(draftKey) { mutableStateOf<TodoDraft?>(null) }
		LaunchedEffect(draftKey, todo) {
			initial =
				parseStoredTodoDraft(repository.loadDraft(draftKey))
					?: todo?.let {
						TodoDraft(
							title = it.title,
							description = it.description,
							priority = it.priority,
							tags = it.tags,
							due = it.due.orEmpty(),
							dependencyIds = it.dependencies.toSet(),
							reminderMinutesBefore = it.reminderMinutesBefore,
							metadata = it.metadata,
							recurrence =
								it.recurrence
									?.takeIf { rule -> rule.keys.all { key -> key in simpleRecurrenceFields } }
									?.string("frequency")
									?.takeIf { frequency -> frequency in recurrenceChoices.map { choice -> choice.first } }
									?: if (it.recurrence == null) "none" else "custom",
							recurrenceInterval = it.recurrence?.int("interval") ?: 1,
							recurrenceCount = it.recurrence?.int("count"),
							originalRecurrence = it.recurrence,
							archived = it.archived,
							dueTimeZone = it.dueTimeZone,
						)
					} ?: TodoDraft(
						title = initialCreateTitle.orEmpty(),
						description = initialCreateDescription.orEmpty(),
					)
		}
		initial?.let { loaded -> TodoEditor(
			initial = loaded,
			isNew = creating,
			existingTags = existingTags,
			availableDependencies =
				all.filter { candidate ->
					candidate.id != todo?.id && (!candidate.archived || candidate.id in todo?.dependencies.orEmpty())
				},
			pickDate = { initialDate, onPicked -> pickDate(context, initialDate, onPicked) },
			pickTime = { initialTime, onPicked -> pickTime(context, initialTime, onPicked) },
			onDraft = { draft ->
				persistDraft(draftKey, storedTodoDraft(draft), "Couldn’t save this todo draft locally. Free storage and try again.")
			},
			operationError = actionError,
			onClose = { draft -> actionScope.launch { closeEditor(draftKey, storedTodoDraft(draft)) } },
			onDiscard = {
				actionScope.launch { discardEditorDraft(draftKey, "Couldn’t discard this todo draft safely. Try again.") }
			},
			onSave = { draft ->
				actionScope.launch { if (
					repository.mutateWithDraftUpdates(
						if (todo == null) "todo.create" else "todo.update",
						draft.payload(todo?.id),
						mapOf(draftKey to null, ACTIVE_TODO_EDITOR_KEY to null),
					).isSuccess
				) {
					if (draft.reminderMinutesBefore != null) requestReminderAccess(context)
					actionError = null
					editorTarget = ""
				} else actionError = "Couldn’t save the todo locally. Try again." }
			},
			onArchive =
				if (todo == null) {
					null
					} else {
						{ archived ->
							actionScope.launch { if (
								repository.mutateWithDraftUpdates(
									"todo.update",
									buildJsonObject { put("id", todo.id); put("archived", archived) },
									mapOf(draftKey to null, ACTIVE_TODO_EDITOR_KEY to null),
								).isSuccess
							) {
								actionError = null
								editorTarget = ""
							} else actionError = "Couldn’t save the archive change locally. Try again." }
					}
				},
		)
		}
	}

	deleting?.let { todo ->
		AlertDialog(
			onDismissRequest = { actionError = null; deleting = null },
			title = { Text("Delete “${todo.title}”?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("This removes the task from Clara and every paired device.")
					actionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(onClick = { actionScope.launch {
					if (repository.mutate("todo.delete", buildJsonObject { put("id", todo.id) }).isSuccess) {
						actionError = null
						deleting = null
					} else actionError = "Couldn’t save the deletion locally. Try again."
				} }) {
					Text("Delete", color = MaterialTheme.colorScheme.error)
				}
			},
			dismissButton = { TextButton(onClick = { actionError = null; deleting = null }) { Text("Cancel") } },
		)
	}
}

@Composable
private fun TodoRowItem(
	todo: TodoRow,
	graph: TodoOverviewGraph,
	blockedBy: List<String>,
	isDragging: Boolean,
	onDone: () -> Unit,
	onEdit: () -> Unit,
	onDelete: () -> Unit,
	onMoveEarlier: () -> Boolean,
	onMoveLater: () -> Boolean,
	allowReorder: Boolean,
	allowCompletion: Boolean,
	modifier: Modifier = Modifier,
) {
	val blocked = blockedBy.isNotEmpty()
	val tagColors = todo.tags.firstOrNull()?.let { todoTagColors(it, LocalCatppuccinColors.current) }
	val rowContent = tagColors?.content ?: MaterialTheme.colorScheme.onSurface
	val rowSecondaryContent = tagColors?.content ?: MaterialTheme.colorScheme.onSurfaceVariant
	val hierarchyIndent = (graph.depth.coerceAtLeast(0) * 24).dp
	Column(
		modifier =
			modifier
				.fillMaxWidth()
				.alpha(if (blocked) BLOCKED_ALPHA else 1f)
				.background(tagColors?.container ?: Color.Transparent)
				.testTag("Todo item ${todo.id}")
				.semantics {
					if (blocked) stateDescription = "Blocked until ${blockedBy.joinToString()}"
					if (allowReorder) {
						customActions =
							listOf(
								CustomAccessibilityAction("Move earlier", onMoveEarlier),
								CustomAccessibilityAction("Move later", onMoveLater),
							)
					}
				},
	) {
		Row(
			modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = hierarchyIndent),
			verticalAlignment = Alignment.CenterVertically,
		) {
			Checkbox(
				checked = todo.done,
				onCheckedChange = { onDone() },
				enabled = allowCompletion && (todo.done || !blocked),
				modifier = Modifier.semantics { contentDescription = "${if (todo.done) "Reopen" else "Complete"} ${todo.title}" },
			)
			Column(modifier = Modifier.weight(1f)) {
				Text(
					todo.title,
					style = MaterialTheme.typography.bodyLarge,
					fontWeight = FontWeight.Medium,
					textDecoration = if (todo.done) TextDecoration.LineThrough else null,
					color = if (isDragging && tagColors == null) MaterialTheme.colorScheme.primary else rowContent,
				)
				if (blocked) {
					Text(
						"Blocked by ${blockedBy.joinToString()}",
						style = MaterialTheme.typography.labelSmall,
						color = rowSecondaryContent,
						maxLines = 1,
						overflow = TextOverflow.Ellipsis,
					)
				}
			}
			IconButton(onClick = onEdit) {
				Icon(
					Icons.Outlined.Edit,
					contentDescription = "Edit ${todo.title}",
					modifier = Modifier.size(20.dp),
					tint = rowSecondaryContent,
				)
			}
			IconButton(onClick = onDelete) {
				Icon(
					Icons.Outlined.DeleteOutline,
					contentDescription = "Delete ${todo.title}",
					modifier = Modifier.size(20.dp),
					tint = rowSecondaryContent,
				)
			}
		}
		HorizontalDivider(
			modifier = Modifier.padding(start = 48.dp),
			thickness = 0.5.dp,
			color = if (tagColors == null) MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f) else rowContent.copy(alpha = 0.18f),
		)
	}
}

private suspend fun persistTodoOrder(
	repository: ClaraRepository,
	items: List<TodoRow>,
	movedId: Int,
	todosById: Map<Int, TodoRow>,
): Boolean {
	val todo = todosById[movedId] ?: return false
	val sortOrder = sortOrderAfterDrop(items, movedId, todosById) ?: return false
	if (sortOrder == todo.sortOrder) return true
	return repository.mutate("todo.update", buildJsonObject { put("id", movedId); put("sortOrder", sortOrder) }).isSuccess
}

private suspend fun persistTodoDropPatch(
	repository: ClaraRepository,
	movedId: Int,
	patch: TodoDropPatch,
): Boolean =
	repository
		.mutate(
			"todo.update",
			buildJsonObject {
				put("id", movedId)
				put("sortOrder", patch.sortOrder)
				patch.dependencyIds?.let { ids ->
					put("dependencyIds", buildJsonArray { ids.forEach { add(JsonPrimitive(it)) } })
				}
			},
		).isSuccess

internal fun restoreTodoOrder(items: List<TodoRow>, ids: List<Int>): List<TodoRow> {
	val byId = items.associateBy(TodoRow::id)
	return ids.mapNotNull(byId::get) + items.filter { it.id !in ids }
}

internal fun canonicalReflectsTodoOrder(items: List<TodoRow>, ids: List<Int>): Boolean {
	val available = items.mapTo(mutableSetOf(), TodoRow::id)
	return items.map(TodoRow::id).filter(ids::contains) == ids.filter(available::contains)
}

@Composable
private fun TodoEditor(
	initial: TodoDraft,
	isNew: Boolean,
	existingTags: List<String>,
	availableDependencies: List<TodoRow>,
	pickDate: (LocalDate?, (LocalDate) -> Unit) -> Unit,
	pickTime: (LocalTime?, (LocalTime) -> Unit) -> Unit,
	onDraft: suspend (TodoDraft) -> Boolean,
	operationError: String?,
	onClose: (TodoDraft) -> Unit,
	onDiscard: () -> Unit,
	onSave: (TodoDraft) -> Unit,
	onArchive: ((Boolean) -> Unit)?,
) {
	var draft by remember(initial) { mutableStateOf(initial) }
	var dependenciesExpanded by rememberSaveable(initial.dependencyIds) { mutableStateOf(initial.dependencyIds.isNotEmpty()) }
	val error = draft.validationError()
	val due = parseTodoDue(draft.due)
	fun updateDraft(value: TodoDraft) {
		draft = value
		clara.app.ui.DurableUiWrites.launch { onDraft(value) }
	}
	AlertDialog(
		onDismissRequest = { onClose(draft) },
		title = { Text(if (isNew) "New todo" else "Edit todo") },
		text = {
			Column(
				Modifier.verticalScroll(rememberScrollState()),
				verticalArrangement = Arrangement.spacedBy(8.dp),
			) {
				OutlinedTextField(draft.title, { updateDraft(draft.copy(title = it)) }, label = { Text("Title") }, modifier = Modifier.fillMaxWidth())
				OutlinedTextField(
					draft.description,
					{ updateDraft(draft.copy(description = it)) },
					label = { Text("Notes") },
					minLines = 2,
					modifier = Modifier.fillMaxWidth(),
				)
				Text("Schedule", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
				FlowRow(
					horizontalArrangement = Arrangement.spacedBy(6.dp),
					verticalArrangement = Arrangement.spacedBy(2.dp),
				) {
					TextButton(
						onClick = {
							pickDate(due?.date) { date -> updateDraft(draft.copy(due = formatTodoDue(date, due?.time))) }
						},
					) { Text(due?.date?.format(todoDateOnlyFormat) ?: "Choose date") }
					if (due != null) {
						TextButton(
							onClick = {
								pickTime(due.time) { time -> updateDraft(draft.copy(due = formatTodoDue(due.date, time))) }
							},
						) { Text(due.time?.format(DateTimeFormatter.ofPattern("HH:mm")) ?: "Add time") }
						if (due.time != null) {
							TextButton(
								onClick = { updateDraft(draft.copy(due = formatTodoDue(due.date, null), reminderMinutesBefore = null)) },
							) { Text("Date only") }
						}
						TextButton(
							onClick = { updateDraft(draft.copy(due = "", reminderMinutesBefore = null, recurrence = "none")) },
						) { Text("Clear") }
					}
				}
				ScheduleChoiceRow(
					label = "Repeat",
					value = recurrenceChoices.firstOrNull { it.first == draft.recurrence }?.second ?: "Custom schedule",
					choices = recurrenceChoices + if (draft.recurrence == "custom") listOf("custom" to "Custom schedule") else emptyList(),
					onSelected = { selected ->
						updateDraft(
							draft.copy(
								recurrence = selected,
								originalRecurrence =
									if (draft.recurrence == "custom" && selected != "custom") null else draft.originalRecurrence,
							),
						)
					},
				)
				if (draft.recurrence != "none" && draft.recurrence != "custom") {
					ScheduleNumberRow(
						label = "Every",
						value = draft.recurrenceInterval,
						valueLabel = recurrenceIntervalLabel(draft.recurrence, draft.recurrenceInterval),
						onValue = { updateDraft(draft.copy(recurrenceInterval = it)) },
						maximum = Int.MAX_VALUE,
					)
					ScheduleChoiceRow(
						label = "Ends",
						value = if (draft.recurrenceCount == null) "Never" else "After ${draft.recurrenceCount} occurrences",
						choices = listOf("never" to "Never", "count" to "After a number of occurrences"),
						onSelected = { updateDraft(draft.copy(recurrenceCount = if (it == "count") draft.recurrenceCount ?: 2 else null)) },
					)
					draft.recurrenceCount?.let { count ->
						ScheduleNumberRow(
							label = "Occurrences",
							value = count,
							valueLabel = count.toString(),
							onValue = { updateDraft(draft.copy(recurrenceCount = it)) },
							maximum = Int.MAX_VALUE,
						)
					}
				}
				ScheduleChoiceRow(
					label = "Reminder",
					value = reminderChoices.firstOrNull { it.first == draft.reminderMinutesBefore }?.second ?: "${draft.reminderMinutesBefore} min",
					choices = reminderChoices.map { (minutes, label) -> (minutes?.toString() ?: "off") to label },
					onSelected = { value -> updateDraft(draft.copy(reminderMinutesBefore = value.takeUnless { it == "off" }?.toInt())) },
					enabled = due?.time != null,
				)
				Text("Organization", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
				TodoTagEditor(
					tags = draft.tags,
					query = draft.tagInput,
					existingTags = existingTags,
					onStateChanged = { tags, query -> updateDraft(draft.copy(tags = tags, tagInput = query)) },
				)
				if (availableDependencies.isNotEmpty()) {
					TodoDisclosureRow(
						label = "Blocked until",
						value = if (draft.dependencyIds.isEmpty()) "Nothing" else "${draft.dependencyIds.size} selected",
						expanded = dependenciesExpanded,
						onClick = { dependenciesExpanded = !dependenciesExpanded },
					)
					if (dependenciesExpanded) {
						availableDependencies.forEach { dependency ->
							Row(verticalAlignment = Alignment.CenterVertically) {
								Checkbox(
									checked = dependency.id in draft.dependencyIds,
									onCheckedChange = { checked ->
									updateDraft(
										draft.copy(
											dependencyIds = if (checked) draft.dependencyIds + dependency.id else draft.dependencyIds - dependency.id,
										),
									)
									},
									modifier = Modifier.semantics { contentDescription = "Depends on ${dependency.title}" },
								)
								Text(dependency.title)
							}
						}
					}
				}
				error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
				operationError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
			}
		},
		confirmButton = { Button(onClick = { onSave(draft) }, enabled = error == null) { Text("Save") } },
		dismissButton = {
			Row {
				onArchive?.let { archive ->
					TextButton(onClick = { archive(!draft.archived) }) { Text(if (draft.archived) "Restore" else "Archive") }
				}
				TextButton(onClick = onDiscard) { Text("Discard") }
			}
		},
	)
}

@Composable
private fun TodoTagEditor(
	tags: List<String>,
	query: String,
	existingTags: List<String>,
	onStateChanged: (List<String>, String) -> Unit,
) {
	var menuDismissed by rememberSaveable { mutableStateOf(false) }
	val suggestions = remember(existingTags, tags, query) { todoTagSuggestions(existingTags, tags, query) }
	val trimmedQuery = query.trim()
	val queryAlreadySelected = tags.any { it.equals(trimmedQuery, ignoreCase = true) }
	val queryMatchesExisting = existingTags.any { it.equals(trimmedQuery, ignoreCase = true) }
	val canCreate = trimmedQuery.isNotEmpty() && !queryAlreadySelected && !queryMatchesExisting

	fun commit(value: String) {
		onStateChanged(addTodoTag(tags, value, existingTags), "")
		menuDismissed = false
	}

	if (tags.isNotEmpty()) {
		FlowRow(
			horizontalArrangement = Arrangement.spacedBy(6.dp),
			verticalArrangement = Arrangement.spacedBy(4.dp),
		) {
			tags.forEachIndexed { index, tag ->
				InputChip(
					selected = index == 0,
					onClick = { onStateChanged(promoteTodoTag(tags, tag), query) },
					label = { Text(if (index == 0) "$tag · main" else tag) },
					trailingIcon = {
						Icon(
							Icons.Outlined.Close,
							contentDescription = "Remove $tag tag",
							modifier =
								Modifier
									.size(18.dp)
									.clickable { onStateChanged(tags.filterIndexed { candidateIndex, _ -> candidateIndex != index }, query) },
						)
					},
					modifier = Modifier.semantics {
						stateDescription = if (index == 0) "Main tag" else "Tap to make main tag"
					},
				)
			}
		}
		Text(
			"The first tag sets the todo color. Tap another tag to make it main.",
			style = MaterialTheme.typography.bodySmall,
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
	}

	Box(Modifier.fillMaxWidth()) {
		OutlinedTextField(
			value = query,
			onValueChange = { value ->
				menuDismissed = false
				val comma = value.lastIndexOf(',')
				if (comma < 0) {
					onStateChanged(tags, value)
				} else {
					var updated = tags
					value.substring(0, comma).split(',').forEach { updated = addTodoTag(updated, it, existingTags) }
					onStateChanged(updated, value.substring(comma + 1).trimStart())
				}
			},
			label = { Text("Add tag") },
			placeholder = { Text("Start typing…") },
			singleLine = true,
			keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
			keyboardActions = KeyboardActions(onDone = { commit(query) }),
			modifier = Modifier.fillMaxWidth().testTag("Todo tag input"),
		)
		DropdownMenu(
			expanded = !menuDismissed && (canCreate || suggestions.isNotEmpty()),
			onDismissRequest = { menuDismissed = true },
			modifier = Modifier.fillMaxWidth(),
		) {
			suggestions.forEach { suggestion ->
				DropdownMenuItem(
					text = { Text(suggestion) },
					onClick = { commit(suggestion) },
				)
			}
			if (canCreate) {
				DropdownMenuItem(
					text = { Text("Create “$trimmedQuery”") },
					onClick = { commit(trimmedQuery) },
				)
			}
		}
	}
}

@Composable
internal fun ScheduleChoiceRow(
	label: String,
	value: String,
	choices: List<Pair<String, String>>,
	onSelected: (String) -> Unit,
	enabled: Boolean = true,
) {
	var expanded by remember { mutableStateOf(false) }
	Box {
		Row(
			Modifier
				.fillMaxWidth()
				.heightIn(min = 48.dp)
				.alpha(if (enabled) 1f else BLOCKED_ALPHA)
				.semantics { contentDescription = "$label, $value" }
				.clickable(enabled = enabled) { expanded = true },
			verticalAlignment = Alignment.CenterVertically,
		) {
			Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
			Text(value, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
			Icon(Icons.Outlined.KeyboardArrowDown, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
			choices.forEach { (key, choiceLabel) ->
				DropdownMenuItem(
					text = { Text(choiceLabel) },
					onClick = { expanded = false; onSelected(key) },
				)
			}
		}
	}
}

@Composable
internal fun ScheduleNumberRow(
	label: String,
	value: Int,
	valueLabel: String,
	onValue: (Int) -> Unit,
	maximum: Int,
) {
	Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
		Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
		TextButton(
			onClick = { onValue((value - 1).coerceAtLeast(1)) },
			enabled = value > 1,
			modifier = Modifier.semantics { contentDescription = "Decrease $label" },
		) { Text("−") }
		Text(valueLabel, modifier = Modifier.padding(horizontal = 4.dp), style = MaterialTheme.typography.bodyMedium)
		TextButton(
			onClick = { onValue((value + 1).coerceAtMost(maximum)) },
			enabled = value < maximum,
			modifier = Modifier.semantics { contentDescription = "Increase $label" },
		) { Text("+") }
	}
}

@Composable
private fun TodoDisclosureRow(
	label: String,
	value: String,
	expanded: Boolean,
	onClick: () -> Unit,
) {
	Row(
		Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(onClick = onClick),
		verticalAlignment = Alignment.CenterVertically,
	) {
		Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
		Text(value, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
		Icon(
			Icons.Outlined.KeyboardArrowDown,
			contentDescription = if (expanded) "Collapse dependencies" else "Expand dependencies",
			tint = MaterialTheme.colorScheme.onSurfaceVariant,
		)
	}
}

internal fun storedTodoDraft(draft: TodoDraft): String =
	buildJsonObject {
		put("title", draft.title)
		put("description", draft.description)
		put("priority", draft.priority)
		put("tags", buildJsonArray { draft.tags.forEach { add(JsonPrimitive(it)) } })
		put("tagInput", draft.tagInput)
		put("due", draft.due)
		put("dependencyIds", buildJsonArray { draft.dependencyIds.sorted().forEach { add(JsonPrimitive(it)) } })
		if (draft.reminderMinutesBefore != null) put("reminderMinutesBefore", draft.reminderMinutesBefore)
		put("metadata", draft.metadata)
		put("recurrence", draft.recurrence)
		put("recurrenceInterval", draft.recurrenceInterval)
		if (draft.recurrenceCount != null) put("recurrenceCount", draft.recurrenceCount)
		if (draft.originalRecurrence != null) put("originalRecurrence", draft.originalRecurrence)
		put("archived", draft.archived)
		if (draft.dueTimeZone != null) put("dueTimeZone", draft.dueTimeZone)
	}.toString()

internal fun parseStoredTodoDraft(value: String?): TodoDraft? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		TodoDraft(
			title = row.string("title").orEmpty(),
			description = row.string("description").orEmpty(),
			priority = row.string("priority") ?: "normal",
			tags =
				normalizeTodoTags(
					row.arrayValue("tags")?.mapNotNull { (it as? JsonPrimitive)?.content }
						?: row.string("tags")?.split(',').orEmpty(),
				),
			tagInput = row.string("tagInput").orEmpty(),
			due = row.string("due").orEmpty(),
			dependencyIds = row.arrayValue("dependencyIds")?.mapNotNull { (it as? JsonPrimitive)?.intOrNull }?.toSet().orEmpty(),
			reminderMinutesBefore = row.int("reminderMinutesBefore"),
			metadata = row.objectValue("metadata") ?: JsonObject(emptyMap()),
			recurrence = row.string("recurrence") ?: "none",
			recurrenceInterval = row.int("recurrenceInterval") ?: 1,
			recurrenceCount = row.int("recurrenceCount"),
			originalRecurrence = row.objectValue("originalRecurrence"),
			archived = row.bool("archived") ?: false,
			dueTimeZone = row.string("dueTimeZone"),
		)
	}.getOrNull()

private fun formatTodoDue(date: LocalDate, time: LocalTime?): String =
	if (time == null) date.format(todoDateOnlyFormat) else LocalDateTime.of(date, time).format(todoDateFormat)

internal fun recurrenceIntervalLabel(frequency: String, count: Int): String {
	val singular =
		when (frequency) {
			"daily" -> "day"
			"weekly" -> "week"
			"monthly" -> "month"
			"yearly" -> "year"
			"hourly" -> "hour"
			else -> "period"
		}
	return if (count == 1) singular else "$count ${singular}s"
}

internal fun showScheduleDatePicker(
	context: Context,
	initial: LocalDate?,
	onPicked: (LocalDate) -> Unit,
) {
	val date = initial ?: LocalDate.now()
	DatePickerDialog(
		context,
		{ _, year, month, day -> onPicked(LocalDate.of(year, month + 1, day)) },
		date.year,
		date.monthValue - 1,
		date.dayOfMonth,
	).show()
}

internal fun showScheduleTimePicker(
	context: Context,
	initial: LocalTime?,
	onPicked: (LocalTime) -> Unit,
) {
	val time = initial ?: LocalTime.now().withSecond(0).withNano(0)
	TimePickerDialog(
		context,
		{ _, hour, minute -> onPicked(LocalTime.of(hour, minute)) },
		time.hour,
		time.minute,
		true,
	).show()
}

private fun todoDraftKey(id: Int?, createTarget: String = NEW_TODO_TARGET): String = "todo:${id ?: createTarget}"

private const val NEW_TODO_TARGET = "new"
private const val ACTIVE_TODO_EDITOR_KEY = "todo:active-editor"
private const val SORT_ORDER_STEP = 1024.0
private const val BLOCKED_ALPHA = 0.48f
private const val TODO_DRAG_LONG_PRESS_MS = 250L
private const val TODO_NEST_THRESHOLD_PX = 32f

private val reminderChoices = listOf(null to "Off", 0 to "At time", 10 to "10 min", 60 to "1 hour", 1440 to "1 day")
internal val recurrenceChoices =
	listOf(
		"none" to "Does not repeat",
		"daily" to "Daily",
		"weekly" to "Weekly",
		"monthly" to "Monthly",
		"yearly" to "Yearly",
		"hourly" to "Hourly",
	)
private val simpleRecurrenceFields = setOf("@type", "frequency", "interval", "count")
