package clara.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.system.notifications.ReminderScheduler
import clara.app.ui.components.QuietCard
import clara.app.ui.design.Amber
import clara.app.ui.design.Coral
import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.int
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.coroutines.delay
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.time.LocalDateTime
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
)

data class TodoDraft(
	val title: String = "",
	val description: String = "",
	val priority: String = "normal",
	val tags: String = "",
	val due: String = "",
	val dependencyIds: Set<Int> = emptySet(),
	val reminderMinutesBefore: Int? = null,
	val metadata: JsonObject = JsonObject(emptyMap()),
) {
	fun validationError(): String? =
		when {
			title.isBlank() -> "A title is required"
			due.isNotBlank() && parseDateTime(due) == null -> "Use YYYY-MM-DD HH:MM for the due date"
			reminderMinutesBefore != null && due.isBlank() -> "Choose a due date before adding a reminder"
			else -> null
		}

	fun payload(id: Int? = null): JsonObject =
		buildJsonObject {
			if (id != null) put("id", id)
			put("title", title.trim())
			put("description", description.trim())
			put("priority", priority)
			put(
				"tags",
				buildJsonArray {
					tags.split(',').map(String::trim).filter(String::isNotEmpty).distinct().forEach { add(JsonPrimitive(it)) }
				},
			)
			put("dependencyIds", buildJsonArray { dependencyIds.sorted().forEach { add(JsonPrimitive(it)) } })
			parseDateTime(due)?.let { date ->
				putJsonObject("dueAt") {
					put("year", date.year)
					put("month", date.monthValue)
					put("day", date.dayOfMonth)
					put("hour", date.hour)
					put("minute", date.minute)
				}
			}
			if (due.isBlank()) put("dueAt", kotlinx.serialization.json.JsonNull)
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
}

private val todoDateFormat = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")

fun parseDateTime(value: String): LocalDateTime? =
	value.trim().takeIf(String::isNotEmpty)?.let { runCatching { LocalDateTime.parse(it, todoDateFormat) }.getOrNull() }

private fun todoRows(rows: List<JsonObject>): List<TodoRow> =
	rows
		.mapNotNull { row ->
			val id = row.int("id") ?: return@mapNotNull null
			val due = row.objectValue("due_at", "dueAt")
			val metadata = row.objectValue("metadata") ?: JsonObject(emptyMap())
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
						LocalDateTime.of(year, month, day, it.int("hour") ?: 0, it.int("minute") ?: 0).format(todoDateFormat)
					},
				sortOrder = row.string("sort_order", "sortOrder")?.toDoubleOrNull() ?: id.toDouble(),
				reminderMinutesBefore = metadata.int("reminderMinutesBefore"),
				metadata = metadata,
			)
		}
		.sortedWith(compareBy<TodoRow> { it.sortOrder }.thenBy { it.id })

@Composable
fun TodosScreen(
	repository: ClaraRepository,
	initialTodoId: Int? = null,
	requestReminderAccess: (android.content.Context) -> Unit = ReminderScheduler::requestExactAlarmAccess,
) {
	val context = LocalContext.current
	val flow = remember(repository) { repository.observeRows("todos") }
	val rawRows by flow.collectAsState(initial = repository.rows("todos"))
	val all = remember(rawRows) { todoRows(rawRows) }
	var completed by rememberSaveable { mutableStateOf(false) }
	var editorTarget by remember(repository) { mutableStateOf(repository.loadDraft(ACTIVE_TODO_EDITOR_KEY).orEmpty()) }
	var initialTargetHandled by rememberSaveable(initialTodoId) { mutableStateOf(false) }
	var deleting by remember { mutableStateOf<TodoRow?>(null) }
	val visible = all.filter { it.done == completed }
	val editing = editorTarget.toIntOrNull()?.let { id -> all.firstOrNull { it.id == id } }
	val creating = editorTarget == NEW_TODO_TARGET
	fun openEditor(target: String) {
		editorTarget = target
		repository.saveDraft(ACTIVE_TODO_EDITOR_KEY, target)
	}
	fun closeEditor() {
		editorTarget = ""
		repository.saveDraft(ACTIVE_TODO_EDITOR_KEY, null)
	}
	LaunchedEffect(initialTodoId, all) {
		if (initialTargetHandled) return@LaunchedEffect
		all.firstOrNull { it.id == initialTodoId }?.let {
			initialTargetHandled = true
			completed = it.done
			openEditor(it.id.toString())
		}
	}

	Box(Modifier.fillMaxSize()) {
	Column(Modifier.fillMaxSize()) {
		Row(
			Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
			horizontalArrangement = Arrangement.spacedBy(8.dp),
		) {
			FilterChip(selected = !completed, onClick = { completed = false }, label = { Text("Open") })
			FilterChip(selected = completed, onClick = { completed = true }, label = { Text("Completed") })
			Spacer(Modifier.weight(1f))
			Text("${visible.size}", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		if (visible.isEmpty()) {
			Column(
				Modifier.weight(1f).fillMaxWidth().padding(32.dp),
				verticalArrangement = Arrangement.Center,
				horizontalAlignment = Alignment.CenterHorizontally,
			) {
				Text(if (completed) "Nothing completed yet" else "Nothing is asking for you", style = MaterialTheme.typography.titleMedium)
				Text(
					if (completed) "Completed work stays here." else "Add a task when something should not be forgotten.",
					style = MaterialTheme.typography.bodyMedium,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		} else {
			LazyColumn(
				modifier = Modifier.weight(1f).padding(horizontal = 16.dp),
				verticalArrangement = Arrangement.spacedBy(8.dp),
			) {
				items(visible, key = { it.id }) { todo ->
					TodoCard(
						todo = todo,
						dependencyNames = todo.dependencies.mapNotNull { dependency -> all.firstOrNull { it.id == dependency }?.title },
						onDone = { repository.mutate("todo.update", buildJsonObject { put("id", todo.id); put("done", !todo.done) }) },
						onEdit = { openEditor(todo.id.toString()) },
						onDelete = { deleting = todo },
						onMove = { direction -> moveTodo(repository, all, todo, direction) },
					)
				}
				item { Spacer(Modifier.padding(bottom = 84.dp)) }
			}
		}
	}
		FloatingActionButton(
			onClick = { openEditor(NEW_TODO_TARGET) },
			modifier = Modifier.align(Alignment.BottomEnd).padding(16.dp),
		) { Icon(Icons.Outlined.Add, contentDescription = "Add todo") }
	}

	if (creating || editing != null) {
		val todo = editing
		val draftKey = todoDraftKey(todo?.id)
		val initial =
			remember(draftKey) {
				parseStoredTodoDraft(repository.loadDraft(draftKey))
					?: todo?.let {
						TodoDraft(
							title = it.title,
							description = it.description,
							priority = it.priority,
							tags = it.tags.joinToString(", "),
							due = it.due.orEmpty(),
							dependencyIds = it.dependencies.toSet(),
							reminderMinutesBefore = it.reminderMinutesBefore,
							metadata = it.metadata,
						)
					} ?: TodoDraft()
			}
		TodoEditor(
			initial = initial,
			isNew = creating,
			availableDependencies = all.filter { it.id != todo?.id },
			onDraft = { repository.saveDraft(draftKey, storedTodoDraft(it)) },
			onDismiss = {
				repository.saveDraft(draftKey, null)
				closeEditor()
			},
			onSave = { draft ->
				if (repository.mutate(if (todo == null) "todo.create" else "todo.update", draft.payload(todo?.id)).isSuccess) {
					if (draft.reminderMinutesBefore != null) requestReminderAccess(context)
					repository.saveDraft(draftKey, null)
					closeEditor()
				}
			},
		)
	}

	deleting?.let { todo ->
		AlertDialog(
			onDismissRequest = { deleting = null },
			title = { Text("Delete “${todo.title}”?") },
			text = { Text("This removes the task from Clara and every paired device.") },
			confirmButton = {
				TextButton(onClick = { repository.mutate("todo.delete", buildJsonObject { put("id", todo.id) }); deleting = null }) {
					Text("Delete", color = MaterialTheme.colorScheme.error)
				}
			},
			dismissButton = { TextButton(onClick = { deleting = null }) { Text("Cancel") } },
		)
	}
}

@Composable
private fun TodoCard(
	todo: TodoRow,
	dependencyNames: List<String>,
	onDone: () -> Unit,
	onEdit: () -> Unit,
	onDelete: () -> Unit,
	onMove: (Int) -> Unit,
) {
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
			Row(verticalAlignment = Alignment.Top) {
				Checkbox(checked = todo.done, onCheckedChange = { onDone() })
				Column(Modifier.weight(1f).padding(top = 10.dp)) {
					Text(
						todo.title,
						style = MaterialTheme.typography.titleMedium,
						textDecoration = if (todo.done) TextDecoration.LineThrough else null,
					)
					if (todo.description.isNotBlank()) Text(todo.description, style = MaterialTheme.typography.bodyMedium)
				}
				IconButton(onClick = onEdit) { Icon(Icons.Outlined.Edit, contentDescription = "Edit ${todo.title}") }
				IconButton(onClick = onDelete) { Icon(Icons.Outlined.DeleteOutline, contentDescription = "Delete ${todo.title}") }
			}
			Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
				val priorityColour = if (todo.priority in setOf("high", "urgent")) Coral else MaterialTheme.colorScheme.primary
				Text(todo.priority.uppercase(), style = MaterialTheme.typography.labelSmall, color = priorityColour)
				todo.due?.let { Text("Due $it", style = MaterialTheme.typography.labelSmall, color = Amber) }
				todo.reminderMinutesBefore?.let { Text(reminderLabel(it), style = MaterialTheme.typography.labelSmall) }
				if (todo.tags.isNotEmpty()) Text(todo.tags.joinToString(" · "), style = MaterialTheme.typography.labelSmall)
			}
			if (dependencyNames.isNotEmpty()) {
				Text("After ${dependencyNames.joinToString()}", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
			HorizontalDivider()
			Row(horizontalArrangement = Arrangement.End, modifier = Modifier.fillMaxWidth()) {
				FilledTonalIconButton(onClick = { onMove(-1) }) { Icon(Icons.Outlined.ArrowUpward, contentDescription = "Move up") }
				Spacer(Modifier.width(8.dp))
				FilledTonalIconButton(onClick = { onMove(1) }) { Icon(Icons.Outlined.ArrowDownward, contentDescription = "Move down") }
			}
		}
	}
}

private fun moveTodo(
	repository: ClaraRepository,
	all: List<TodoRow>,
	todo: TodoRow,
	direction: Int,
) {
	val peers = all.filter { it.done == todo.done }
	val index = peers.indexOfFirst { it.id == todo.id }
	val other = peers.getOrNull(index + direction) ?: return
	repository.mutate("todo.update", buildJsonObject { put("id", todo.id); put("sortOrder", other.sortOrder) })
	repository.mutate("todo.update", buildJsonObject { put("id", other.id); put("sortOrder", todo.sortOrder) })
}

@Composable
private fun TodoEditor(
	initial: TodoDraft,
	isNew: Boolean,
	availableDependencies: List<TodoRow>,
	onDraft: (TodoDraft) -> Unit,
	onDismiss: () -> Unit,
	onSave: (TodoDraft) -> Unit,
) {
	var draft by remember(initial) { mutableStateOf(initial) }
	val error = draft.validationError()
	LaunchedEffect(draft) {
		delay(250)
		onDraft(draft)
	}
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text(if (isNew) "New todo" else "Edit todo") },
		text = {
			Column(
				Modifier.verticalScroll(rememberScrollState()),
				verticalArrangement = Arrangement.spacedBy(10.dp),
			) {
				OutlinedTextField(draft.title, { draft = draft.copy(title = it) }, label = { Text("Title") }, modifier = Modifier.fillMaxWidth())
				OutlinedTextField(
					draft.description,
					{ draft = draft.copy(description = it) },
					label = { Text("Notes") },
					minLines = 2,
					modifier = Modifier.fillMaxWidth(),
				)
				Text("Priority", style = MaterialTheme.typography.labelMedium)
				FlowRow(
					horizontalArrangement = Arrangement.spacedBy(6.dp),
					verticalArrangement = Arrangement.spacedBy(6.dp),
					maxItemsInEachRow = 3,
				) {
					listOf("low", "normal", "high", "urgent").forEach { priority ->
						FilterChip(selected = draft.priority == priority, onClick = { draft = draft.copy(priority = priority) }, label = { Text(priority) })
					}
				}
				OutlinedTextField(draft.due, { draft = draft.copy(due = it) }, label = { Text("Due · YYYY-MM-DD HH:MM") }, modifier = Modifier.fillMaxWidth())
				Text("Reminder", style = MaterialTheme.typography.labelMedium)
				FlowRow(
					horizontalArrangement = Arrangement.spacedBy(6.dp),
					verticalArrangement = Arrangement.spacedBy(6.dp),
					maxItemsInEachRow = 3,
				) {
					reminderChoices.forEach { (minutes, label) ->
						FilterChip(
							selected = draft.reminderMinutesBefore == minutes,
							onClick = { draft = draft.copy(reminderMinutesBefore = minutes) },
							label = { Text(label) },
						)
					}
				}
				OutlinedTextField(draft.tags, { draft = draft.copy(tags = it) }, label = { Text("Tags · comma separated") }, modifier = Modifier.fillMaxWidth())
				if (availableDependencies.isNotEmpty()) {
					Text("Blocked until", style = MaterialTheme.typography.labelMedium)
					availableDependencies.forEach { dependency ->
						Row(verticalAlignment = Alignment.CenterVertically) {
							Checkbox(
								checked = dependency.id in draft.dependencyIds,
								onCheckedChange = { checked ->
									draft = draft.copy(
										dependencyIds = if (checked) draft.dependencyIds + dependency.id else draft.dependencyIds - dependency.id,
									)
								},
								modifier = Modifier.semantics { contentDescription = "Depends on ${dependency.title}" },
							)
							Text(dependency.title)
						}
					}
				}
				error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
			}
		},
		confirmButton = { Button(onClick = { onSave(draft) }, enabled = error == null) { Text("Save") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

internal fun storedTodoDraft(draft: TodoDraft): String =
	buildJsonObject {
		put("title", draft.title)
		put("description", draft.description)
		put("priority", draft.priority)
		put("tags", draft.tags)
		put("due", draft.due)
		put("dependencyIds", buildJsonArray { draft.dependencyIds.sorted().forEach { add(JsonPrimitive(it)) } })
		if (draft.reminderMinutesBefore != null) put("reminderMinutesBefore", draft.reminderMinutesBefore)
		put("metadata", draft.metadata)
	}.toString()

internal fun parseStoredTodoDraft(value: String?): TodoDraft? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		TodoDraft(
			title = row.string("title").orEmpty(),
			description = row.string("description").orEmpty(),
			priority = row.string("priority") ?: "normal",
			tags = row.string("tags").orEmpty(),
			due = row.string("due").orEmpty(),
			dependencyIds = row.arrayValue("dependencyIds")?.mapNotNull { (it as? JsonPrimitive)?.intOrNull }?.toSet().orEmpty(),
			reminderMinutesBefore = row.int("reminderMinutesBefore"),
			metadata = row.objectValue("metadata") ?: JsonObject(emptyMap()),
		)
	}.getOrNull()

private fun todoDraftKey(id: Int?): String = "todo:${id ?: "new"}"

private const val NEW_TODO_TARGET = "new"
private const val ACTIVE_TODO_EDITOR_KEY = "todo:active-editor"

private val reminderChoices = listOf(null to "Off", 0 to "At time", 10 to "10 min", 60 to "1 hour", 1440 to "1 day")

private fun reminderLabel(minutes: Int): String =
	when (minutes) {
		0 -> "Reminder at due time"
		1440 -> "Reminder 1 day before"
		60 -> "Reminder 1 hour before"
		else -> "Reminder $minutes min before"
	}
