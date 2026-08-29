package clara.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.system.calendar.expandCalendarOccurrences
import clara.app.system.calendar.localDateTime
import clara.app.system.notifications.ReminderScheduler
import clara.app.ui.components.QuietTab
import clara.app.ui.design.LocalCatppuccinColors
import clara.app.ui.model.bool
import clara.app.ui.model.arrayValue
import clara.app.ui.model.int
import clara.app.ui.model.long
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.time.Duration
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.YearMonth
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.time.temporal.ChronoUnit
import java.util.Locale

enum class CalendarMode { MONTH, AGENDA }

data class EventRow(
	val id: Int,
	val title: String,
	val description: String,
	val allDay: Boolean,
	val start: LocalDateTime,
	val duration: String,
	val recurrence: String?,
	val location: String,
	val timeZone: String,
	val reminderMinutesBefore: Int? = null,
	val attendees: List<String> = emptyList(),
	val metadata: JsonObject = JsonObject(emptyMap()),
	val calendarLink: CalendarLinkRow? = null,
	val occurrenceKey: String = "event:$id",
	val recurrenceRule: JsonObject? = null,
	val isSeries: Boolean = recurrenceRule != null,
)

data class CalendarLinkRow(
	val id: String,
	val eventId: Int,
	val providerCalendarId: String,
	val providerEventId: String?,
	val ownership: String,
	val state: String,
	val blockedReason: String?,
	val conflictReason: String?,
	val conflictFields: List<String>,
)

data class DeviceCalendarRow(
	val providerCalendarId: String,
	val displayName: String,
	val selected: Boolean,
	val available: Boolean,
	val writable: Boolean,
)

data class DatedTodoRow(
	val id: Int,
	val title: String,
	val description: String,
	val done: Boolean,
	val priority: String,
	val due: LocalDateTime,
	val allDay: Boolean,
	val blockedBy: List<String>,
) {
	val blocked: Boolean get() = blockedBy.isNotEmpty()
}

data class EventDraft(
	val title: String = "",
	val description: String = "",
	val allDay: Boolean = false,
	val start: String = "",
	val end: String = "",
	val recurrence: String = "none",
	val recurrenceInterval: Int = 1,
	val recurrenceEnd: String = "never",
	val recurrenceCount: Int? = null,
	val recurrenceUntil: String = "",
	val originalRecurrence: JsonObject? = null,
	val originalCustomRecurrence: Boolean = false,
	val location: String = "",
	val timeZone: String = ZoneId.systemDefault().id,
	val reminderMinutesBefore: Int? = null,
	val metadata: JsonObject = JsonObject(emptyMap()),
) {
	fun validationError(): String? {
		if (title.isBlank()) return "A title is required"
		val startAt = parseEventDate(start, allDay) ?: return if (allDay) "Use YYYY-MM-DD for the start" else "Use YYYY-MM-DD HH:MM for the start"
		val endAt = parseEventDate(end, allDay) ?: return if (allDay) "Use YYYY-MM-DD for the end" else "Use YYYY-MM-DD HH:MM for the end"
		if (endAt < startAt) return "The event cannot end before it starts"
		if (runCatching { ZoneId.of(timeZone) }.isFailure) return "Choose a valid time zone"
		if (recurrence !in recurrenceChoices.map { it.first } && !(recurrence == "custom" && (originalRecurrence != null || originalCustomRecurrence))) {
			return "Choose a supported repeat frequency"
		}
		if (recurrence !in setOf("none", "custom") && recurrenceInterval < 1) return "Repeat interval must be positive"
		if (recurrence !in setOf("none", "custom") && recurrenceEnd !in setOf("never", "count", "until")) {
			return "Choose when the repeat ends"
		}
		if (recurrence !in setOf("none", "custom") && recurrenceEnd == "count" && (recurrenceCount == null || recurrenceCount < 1)) {
			return "Occurrence count must be positive"
		}
		if (recurrence !in setOf("none", "custom") && recurrenceEnd == "until") {
			val until = runCatching { LocalDate.parse(recurrenceUntil, eventDate) }.getOrNull() ?: return "Choose a valid repeat end"
			if (until < startAt.toLocalDate()) return "The repeat cannot end before it starts"
		}
		return null
	}

	fun payload(id: Int? = null): JsonObject {
		val startAt = checkNotNull(parseEventDate(start, allDay))
		val endAt = checkNotNull(parseEventDate(end, allDay))
		val outputMetadata =
			metadata
				.filterKeys { it !in setOf("location", "reminderMinutesBefore", "recurrenceSetDisabled", "calendarRemindersDisabled") }
				.toMutableMap()
		if (location.isNotBlank()) outputMetadata["location"] = JsonPrimitive(location.trim())
		if (reminderMinutesBefore != null) outputMetadata["reminderMinutesBefore"] = JsonPrimitive(reminderMinutesBefore)
		if (reminderMinutesBefore == null && metadata.int("reminderMinutesBefore") != null) {
			outputMetadata["calendarRemindersDisabled"] = JsonPrimitive(true)
		}
		if (originalCustomRecurrence && recurrence == "none") outputMetadata["recurrenceSetDisabled"] = JsonPrimitive(true)
		return buildJsonObject {
			if (id != null) put("id", id)
			put("title", title.trim())
			put("description", description.trim())
			put("allDay", allDay)
			putJsonObject("at") {
				put("year", startAt.year)
				put("month", startAt.monthValue)
				put("day", startAt.dayOfMonth)
				if (!allDay) {
					put("hour", startAt.hour)
					put("minute", startAt.minute)
				}
				put("timeZone", timeZone)
			}
			put("duration", eventDuration(startAt, endAt, allDay))
			put("metadata", JsonObject(outputMetadata))
			put("recurrence", recurrencePayload())
		}
	}

	private fun recurrencePayload(): kotlinx.serialization.json.JsonElement {
		if (recurrence == "none") return JsonNull
		if (recurrence == "custom") return originalRecurrence ?: JsonNull
		val values =
			originalRecurrence
				?.takeIf { it.string("frequency") == recurrence }
				?.toMutableMap()
				?: mutableMapOf()
		values["@type"] = JsonPrimitive("RecurrenceRule")
		values["frequency"] = JsonPrimitive(recurrence)
		if (recurrenceInterval == 1) values.remove("interval") else values["interval"] = JsonPrimitive(recurrenceInterval)
		values.remove("count")
		values.remove("until")
		when (recurrenceEnd) {
			"count" -> values["count"] = JsonPrimitive(checkNotNull(recurrenceCount))
			"until" -> {
				val originalUntil = originalRecurrence?.string("until")
				values["until"] =
					JsonPrimitive(
						originalUntil?.takeIf { it.take(10) == recurrenceUntil }
							?: "${recurrenceUntil}T23:59:59",
					)
			}
		}
		return JsonObject(values)
	}
}

private val eventDateTime = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")
private val eventDate = DateTimeFormatter.ISO_LOCAL_DATE

fun parseEventDate(value: String, allDay: Boolean): LocalDateTime? =
	runCatching {
		if (allDay) LocalDate.parse(value.trim(), eventDate).atStartOfDay() else LocalDateTime.parse(value.trim(), eventDateTime)
	}.getOrNull()

fun eventDuration(start: LocalDateTime, end: LocalDateTime, allDay: Boolean): String {
	if (allDay) {
		val days = ChronoUnit.DAYS.between(start.toLocalDate(), end.toLocalDate()) + 1
		return if (days <= 1) "PT0S" else "P${days}D"
	}
	val seconds = Duration.between(start, end).seconds
	if (seconds <= 0) return "PT0S"
	val days = seconds / 86_400
	val hours = seconds % 86_400 / 3_600
	val minutes = seconds % 3_600 / 60
	val remainder = seconds % 60
	val datePart = if (days > 0) "${days}D" else ""
	val timePart = buildString {
		if (hours > 0) append("${hours}H")
		if (minutes > 0) append("${minutes}M")
		if (remainder > 0) append("${remainder}S")
	}
	return "P$datePart${if (timePart.isNotEmpty()) "T$timePart" else ""}"
}

internal fun calendarLinkRows(rows: List<JsonObject>): Map<Int, CalendarLinkRow> =
	rows.mapNotNull { row ->
		if (row.string("entity_type") != "event") return@mapNotNull null
		val conflict =
			row.string("conflict_json")?.let { encoded ->
				runCatching { Json.parseToJsonElement(encoded) as? JsonObject }.getOrNull()
			}
		val eventId = row.int("entity_id") ?: return@mapNotNull null
		eventId to
			CalendarLinkRow(
				id = row.string("id") ?: return@mapNotNull null,
				eventId = eventId,
				providerCalendarId = row.string("provider_calendar_id") ?: return@mapNotNull null,
				providerEventId = row.string("provider_event_id"),
				ownership = row.string("ownership") ?: return@mapNotNull null,
				state = row.string("state") ?: return@mapNotNull null,
				blockedReason = row.string("blocked_reason"),
				conflictReason = conflict?.string("reason"),
				conflictFields =
					conflict
						?.arrayValue("fields")
						?.mapNotNull { (it as? JsonPrimitive)?.content }
						.orEmpty(),
			)
	}.toMap()

internal fun deviceCalendarRows(rows: List<JsonObject>): List<DeviceCalendarRow> =
	rows.mapNotNull { row ->
		DeviceCalendarRow(
			providerCalendarId = row.string("provider_calendar_id", "id") ?: return@mapNotNull null,
			displayName = row.string("display_name") ?: "Android calendar",
			selected = row.bool("selected") == true,
			available = row.bool("available") == true,
			writable = row.bool("writable") == true,
		)
	}.sortedWith(compareByDescending<DeviceCalendarRow> { it.available && it.selected }.thenBy { it.displayName.lowercase() })

private fun eventRows(
	rows: List<JsonObject>,
	links: Map<Int, CalendarLinkRow> = emptyMap(),
): List<EventRow> =
	rows.mapNotNull { row ->
		val at = row.objectValue("at") ?: return@mapNotNull null
		val date =
			runCatching {
				LocalDateTime.of(
					at.int("year") ?: return@mapNotNull null,
					at.int("month") ?: return@mapNotNull null,
					at.int("day") ?: return@mapNotNull null,
					at.int("hour") ?: 0,
					at.int("minute") ?: 0,
				)
			}.getOrNull() ?: return@mapNotNull null
		val recurrence = row.objectValue("recurrence")?.string("frequency")
		val recurrenceRule = row.objectValue("recurrence")
		val metadata = row.objectValue("metadata") ?: JsonObject(emptyMap())
		val recurrenceSet =
			metadata.objectValue("recurrenceSet").takeUnless { metadata.bool("recurrenceSetDisabled") == true }
		val isSeries =
			recurrenceRule != null ||
				recurrenceSet?.arrayValue("rules")?.isNotEmpty() == true ||
				recurrenceSet?.arrayValue("additionalDates")?.isNotEmpty() == true
		EventRow(
			id = row.int("id") ?: return@mapNotNull null,
			title = row.string("title") ?: "Untitled",
			description = row.string("description").orEmpty(),
			allDay = row.bool("all_day", "allDay") ?: (row.int("all_day") == 1),
			start = date,
			duration = row.string("duration") ?: "PT0S",
			recurrence = recurrence,
			recurrenceRule = recurrenceRule,
			isSeries = isSeries,
			location = metadata.string("location").orEmpty(),
			timeZone = at.string("timeZone") ?: ZoneId.systemDefault().id,
			reminderMinutesBefore = metadata.int("reminderMinutesBefore"),
			attendees = calendarAttendeeLabels(metadata),
			metadata = metadata,
			calendarLink = links[row.int("id")],
		)
	}.sortedBy { it.start }

internal fun calendarAttendeeLabels(metadata: JsonObject): List<String> =
	metadata
		.objectValue("androidCalendar")
		?.arrayValue("attendees")
		.orEmpty()
		.mapNotNull { it as? JsonObject }
		.mapNotNull { attendee ->
			val name = attendee.string("name")?.trim().orEmpty()
			val email = attendee.string("email")?.trim().orEmpty()
			when {
				name.isNotEmpty() && email.isNotEmpty() -> "$name · $email"
				name.isNotEmpty() -> name
				email.isNotEmpty() -> email
				else -> null
			}
		}
		.distinct()

internal fun calendarProviderReminderMinutes(metadata: JsonObject): List<Int> =
	metadata
		.objectValue("androidCalendar")
		?.arrayValue("reminders")
		.orEmpty()
		.mapNotNull { (it as? JsonObject)?.int("minutes") }
		.distinct()

internal data class EventOccurrenceRows(
	val events: List<EventRow>,
	val truncated: Boolean,
)

internal fun eventOccurrenceRows(
	rows: List<JsonObject>,
	links: Map<Int, CalendarLinkRow>,
	fromEpochMs: Long,
	toEpochMsExclusive: Long,
): EventOccurrenceRows {
	val items = eventRows(rows, links).associateBy(EventRow::id)
	val expansion = expandCalendarOccurrences(rows, fromEpochMs, toEpochMsExclusive)
	return EventOccurrenceRows(
		events =
			expansion.occurrences.mapNotNull { occurrence ->
				items[occurrence.itemId]?.let { item ->
					item.copy(
						start = occurrence.localDateTime(item.timeZone, item.allDay),
						occurrenceKey = "event:${occurrence.key}",
					)
				}
			},
		truncated = expansion.truncated,
	)
}

internal fun datedTodoRows(rows: List<JsonObject>): List<DatedTodoRow> {
	val doneById = rows.mapNotNull { row -> row.int("id")?.let { it to (row.bool("done") == true) } }.toMap()
	val titleById = rows.mapNotNull { row -> row.int("id")?.let { it to row.string("title").orEmpty().trim() } }.toMap()
	return rows.mapNotNull { row ->
		if (row.long("archived_at", "archivedAt") != null || row.bool("archived") == true) return@mapNotNull null
		val due = row.objectValue("due_at", "dueAt") ?: return@mapNotNull null
		val year = due.int("year") ?: return@mapNotNull null
		val month = due.int("month") ?: return@mapNotNull null
		val day = due.int("day") ?: return@mapNotNull null
		val date =
			runCatching { LocalDateTime.of(year, month, day, due.int("hour") ?: 0, due.int("minute") ?: 0) }
				.getOrNull() ?: return@mapNotNull null
		val incompleteDependencies =
			if (row.bool("done") == true) {
				emptyList()
			} else {
				row.arrayValue("dependency_ids", "dependencyIds")
					?.mapNotNull { (it as? JsonPrimitive)?.intOrNull }
					.orEmpty()
					.filter { doneById[it] != true }
					.distinct()
			}
		DatedTodoRow(
			id = row.int("id") ?: return@mapNotNull null,
			title = row.string("title") ?: "Untitled",
			description = row.string("description").orEmpty(),
			done = row.bool("done") ?: false,
			priority = row.string("priority") ?: "normal",
			due = date,
			allDay = due.int("hour") == null,
			blockedBy = incompleteDependencies.map { id -> titleById[id]?.takeIf(String::isNotBlank) ?: "todo #$id" },
		)
	}.sortedBy { it.due }
}

internal fun DatedTodoRow.blockedExplanation(): String? =
	blockedBy.takeIf(List<String>::isNotEmpty)?.joinToString(prefix = "Blocked until ")

@Composable
fun CalendarScreen(
	repository: ClaraRepository,
	initialEventId: Int? = null,
	requestReminderAccess: (android.content.Context) -> Unit = ReminderScheduler::requestExactAlarmAccess,
	pickDate: (android.content.Context, LocalDate?, (LocalDate) -> Unit) -> Unit = ::showScheduleDatePicker,
	pickTime: (android.content.Context, LocalTime?, (LocalTime) -> Unit) -> Unit = ::showScheduleTimePicker,
) {
	val context = LocalContext.current
	val actionScope = rememberCoroutineScope()
	val eventFlow = remember(repository) { repository.observeRows("events") }
	val todoFlow = remember(repository) { repository.observeRows("todos") }
	val calendarLinkFlow = remember(repository) { repository.observeRows("calendarLinks") }
	val deviceCalendarFlow = remember(repository) { repository.observeRows("deviceCalendars") }
	val rawEvents by eventFlow.collectAsState(initial = emptyList())
	val rawTodos by todoFlow.collectAsState(initial = emptyList())
	val rawCalendarLinks by calendarLinkFlow.collectAsState(initial = emptyList())
	val rawDeviceCalendars by deviceCalendarFlow.collectAsState(initial = emptyList())
	val calendarLinks = remember(rawCalendarLinks) { calendarLinkRows(rawCalendarLinks) }
	val deviceCalendars = remember(rawDeviceCalendars) { deviceCalendarRows(rawDeviceCalendars) }
	val eventItems = remember(rawEvents, calendarLinks) { eventRows(rawEvents, calendarLinks) }
	val todos = remember(rawTodos) { datedTodoRows(rawTodos) }
	var modeName by rememberSaveable { mutableStateOf(CalendarMode.AGENDA.name) }
	var monthValue by rememberSaveable { mutableStateOf(YearMonth.now().toString()) }
	var selectedDateValue by rememberSaveable { mutableStateOf(LocalDate.now().toString()) }
	var agendaYears by rememberSaveable { mutableStateOf(1) }
	var editorTarget by remember(repository) { mutableStateOf("") }
	LaunchedEffect(repository) { editorTarget = repository.loadDraft(ACTIVE_EVENT_EDITOR_KEY).orEmpty() }
	var initialTargetHandled by rememberSaveable(initialEventId) { mutableStateOf(false) }
	var deleting by remember { mutableStateOf<EventRow?>(null) }
	var ownershipTarget by remember { mutableStateOf<EventRow?>(null) }
	var linkingTarget by remember { mutableStateOf<EventRow?>(null) }
	var movingTarget by remember { mutableStateOf<EventRow?>(null) }
	var managingLinkTarget by remember { mutableStateOf<EventRow?>(null) }
	var detachingTarget by remember { mutableStateOf<EventRow?>(null) }
	var linkActionError by remember { mutableStateOf<String?>(null) }
	var actionError by remember { mutableStateOf<String?>(null) }
	val mode = runCatching { CalendarMode.valueOf(modeName) }.getOrDefault(CalendarMode.AGENDA)
	val month = runCatching { YearMonth.parse(monthValue) }.getOrDefault(YearMonth.now())
	val selectedDate = runCatching { LocalDate.parse(selectedDateValue) }.getOrDefault(LocalDate.now())
	val occurrenceRange =
		remember(mode, month, agendaYears) {
			val from = if (mode == CalendarMode.MONTH) month.atDay(1).minusDays(2) else LocalDate.now().minusDays(2)
			val to = if (mode == CalendarMode.MONTH) month.plusMonths(1).atDay(1).plusDays(2) else LocalDate.now().plusYears(agendaYears.toLong()).plusDays(2)
			from.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli() to
				to.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
		}
	val occurrenceRows =
		remember(rawEvents, calendarLinks, occurrenceRange) {
			eventOccurrenceRows(rawEvents, calendarLinks, occurrenceRange.first, occurrenceRange.second)
		}
	val events = occurrenceRows.events
	val editing = editorTarget.toIntOrNull()?.let { id -> eventItems.firstOrNull { it.id == id } }
	val creating = editorTarget == NEW_EVENT_TARGET
	suspend fun persistDraft(key: String, value: String?, message: String): Boolean {
		val saved = repository.replaceDrafts(mapOf(key to value)).isSuccess
		if (saved) actionError = null else actionError = message
		return saved
	}
	suspend fun openEditor(target: String): Boolean {
		if (!persistDraft(ACTIVE_EVENT_EDITOR_KEY, target, "Couldn’t open the event editor safely. Free storage and try again.")) return false
		editorTarget = target
		return true
	}
	suspend fun closeEditor(draftKey: String, draftValue: String): Boolean {
		if (repository.replaceDrafts(mapOf(draftKey to draftValue, ACTIVE_EVENT_EDITOR_KEY to null)).isFailure) {
			actionError = "Couldn’t save and close this event draft safely. Free storage and try again."
			return false
		}
		actionError = null
		editorTarget = ""
		return true
	}
	suspend fun discardEditorDraft(draftKey: String, failureMessage: String): Boolean {
		if (repository.replaceDrafts(mapOf(draftKey to null, ACTIVE_EVENT_EDITOR_KEY to null)).isFailure) {
			actionError = failureMessage
			return false
		}
		actionError = null
		editorTarget = ""
		return true
	}
	fun openEvent(event: EventRow) {
		actionError = null
		if (event.calendarLink?.ownership == "device_only" || event.calendarLink?.state == "conflict") {
			linkActionError = null
			ownershipTarget = event
		} else {
			actionScope.launch { openEditor(event.id.toString()) }
		}
	}
	fun toggleTodo(todo: DatedTodoRow) {
		if (!todo.done && todo.blocked) {
			actionError = todo.blockedExplanation()
			return
		}
		actionScope.launch {
			if (repository.mutate("todo.update", buildJsonObject { put("id", todo.id); put("done", !todo.done) }).isSuccess) {
				actionError = null
			} else actionError = "Couldn’t save the todo change locally. Try again."
		}
	}
	LaunchedEffect(initialEventId, eventItems) {
		if (!initialTargetHandled && initialEventId != null && eventItems.any { it.id == initialEventId }) {
			if (openEditor(initialEventId.toString())) initialTargetHandled = true
		}
	}

	Box(Modifier.fillMaxSize()) {
		Column(Modifier.fillMaxSize()) {
			Row(
				Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp),
				horizontalArrangement = Arrangement.spacedBy(4.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				QuietTab(mode == CalendarMode.MONTH, "Month") { modeName = CalendarMode.MONTH.name }
				QuietTab(mode == CalendarMode.AGENDA, "Agenda") { modeName = CalendarMode.AGENDA.name }
				Spacer(Modifier.weight(1f))
				TextButton(onClick = { monthValue = YearMonth.now().toString(); selectedDateValue = LocalDate.now().toString() }) { Text("Today") }
			}
			if (!creating && editing == null && deleting == null) {
				actionError?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) }
			}
			when (mode) {
				CalendarMode.MONTH ->
					MonthView(
						month,
						selectedDate,
						events,
						todos,
						{ monthValue = it.toString() },
						{ selectedDateValue = it.toString() },
						::openEvent,
						::toggleTodo,
						occurrenceRows.truncated,
					)
				CalendarMode.AGENDA ->
					AgendaView(
						events,
						todos,
						onEdit = ::openEvent,
						onDelete = { actionError = null; deleting = it },
						onToggleTodo = ::toggleTodo,
						onShowLater = { agendaYears += 1 },
						truncated = occurrenceRows.truncated,
					)
			}
		}
		SmallFloatingActionButton(onClick = { actionScope.launch { openEditor(NEW_EVENT_TARGET) } }, modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp)) {
			Icon(Icons.Outlined.Add, contentDescription = "Add event")
		}
	}

	if (creating || editing != null) {
		val event = editing
		val now = LocalDateTime.now().withSecond(0).withNano(0)
		val draftKey = eventDraftKey(event?.id)
		var initial by remember(draftKey) { mutableStateOf<EventDraft?>(null) }
		LaunchedEffect(draftKey, event) {
			initial = run {
				val restored = parseStoredEventDraft(repository.loadDraft(draftKey))
				if (restored != null) {
					upgradeStoredEventDraft(restored, event)
				} else {
					event?.let {
						EventDraft(
							title = it.title,
							description = it.description,
							allDay = it.allDay,
							start = if (it.allDay) it.start.toLocalDate().format(eventDate) else it.start.format(eventDateTime),
							end =
								if (it.allDay) {
									eventEnd(it).minusDays(if (it.duration == "PT0S") 0 else 1).toLocalDate().format(eventDate)
								} else {
									eventEnd(it).format(eventDateTime)
								},
							recurrence = it.recurrence ?: if (it.isSeries) "custom" else "none",
							recurrenceInterval = it.recurrenceRule?.int("interval") ?: 1,
							recurrenceEnd =
								when {
									it.recurrenceRule?.int("count") != null -> "count"
									it.recurrenceRule?.string("until") != null -> "until"
									else -> "never"
								},
							recurrenceCount = it.recurrenceRule?.int("count"),
							recurrenceUntil = it.recurrenceRule?.string("until")?.take(10).orEmpty(),
							originalRecurrence = it.recurrenceRule,
							originalCustomRecurrence = it.isSeries && it.recurrenceRule == null,
							location = it.location,
							timeZone = it.timeZone,
							reminderMinutesBefore = it.reminderMinutesBefore,
							metadata = it.metadata,
						)
					} ?: EventDraft(start = now.format(eventDateTime), end = now.plusHours(1).format(eventDateTime))
				}
			}
		}
		initial?.let { loaded -> EventEditor(
			initial = loaded,
			isNew = creating,
			isSeries = event?.isSeries == true,
			onDraft = {
				persistDraft(draftKey, storedEventDraft(it), "Couldn’t save this event draft locally. Free storage and try again.")
			},
			operationError = actionError,
			pickDate = { initialDate, onPicked -> pickDate(context, initialDate, onPicked) },
			pickTime = { initialTime, onPicked -> pickTime(context, initialTime, onPicked) },
			onClose = { draft -> actionScope.launch { closeEditor(draftKey, storedEventDraft(draft)) } },
			onDiscard = {
				actionScope.launch { discardEditorDraft(draftKey, "Couldn’t discard this event draft safely. Try again.") }
			},
			onSave = { draft ->
				actionScope.launch { if (
					repository.mutateWithDraftUpdates(
						if (event == null) "event.create" else "event.update",
						draft.payload(event?.id),
						mapOf(draftKey to null, ACTIVE_EVENT_EDITOR_KEY to null),
					).isSuccess
				) {
					if (draft.reminderMinutesBefore != null) requestReminderAccess(context)
					actionError = null
					editorTarget = ""
				} else actionError = "Couldn’t save the event locally. Try again." }
			},
			linkStatus = event?.calendarLink?.let { calendarLinkStatus(it, deviceCalendars.calendarName(it.providerCalendarId)) },
			onManageAndroid =
				if (event?.calendarLink?.ownership == "linked" && event.calendarLink.state != "conflict") {
					{
						linkActionError = null
						managingLinkTarget = event
					}
				} else {
					null
				},
			onLinkToAndroid =
				if (event != null && event.calendarLink == null && deviceCalendars.any(DeviceCalendarRow::isUsableLinkTarget)) {
					{
						linkActionError = null
						linkingTarget = event
					}
				} else {
					null
				},
			onMoveToAndroid =
				if (event?.calendarLink?.let { link ->
						link.ownership == "linked" &&
							link.state == "active" &&
							deviceCalendars.any { it.isUsableLinkTarget() && it.providerCalendarId != link.providerCalendarId }
					} == true
				) {
					{
						linkActionError = null
						movingTarget = event
					}
				} else {
					null
				},
		)
		}
	}
	deleting?.let { event ->
		AlertDialog(
			onDismissRequest = { actionError = null; deleting = null },
			title = { Text("Delete “${event.title}”?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text(
						if (event.calendarLink?.ownership == "linked") {
							"This deletes the event from Clara and ${deviceCalendars.calendarName(event.calendarLink.providerCalendarId)}."
						} else {
							"This event will disappear from Clara's calendar."
						},
					)
					actionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(onClick = { actionScope.launch {
					if (repository.mutate("event.delete", buildJsonObject { put("id", event.id) }).isSuccess) {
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
	ownershipTarget?.let { event ->
		val link = event.calendarLink ?: return@let
		CalendarOwnershipDialog(
			event = event,
			link = link,
			calendar = deviceCalendars.firstOrNull { it.providerCalendarId == link.providerCalendarId },
			error = linkActionError,
			onPromote = {
				actionScope.launch {
				if (repository.mutate("phone.calendar.promote", buildJsonObject { put("link_id", link.id) }).isSuccess) {
					linkActionError = null
					ownershipTarget = null
				} else linkActionError = "Unable to queue change"
				}
			},
			onResolve = { resolution ->
				actionScope.launch {
				if (repository.mutate(
					"phone.calendar.conflict.resolve",
					buildJsonObject { put("link_id", link.id); put("resolution", resolution) },
				).isSuccess) {
					linkActionError = null
					ownershipTarget = null
				} else linkActionError = "Unable to queue change"
				}
			},
			onDismiss = { linkActionError = null; ownershipTarget = null },
		)
	}
	linkingTarget?.let { event ->
		CalendarLinkTargetDialog(
			event = event,
			calendars = deviceCalendars.filter(DeviceCalendarRow::isUsableLinkTarget),
			error = linkActionError,
			onSelect = { calendar ->
				actionScope.launch {
				if (repository.mutate(
					"phone.calendar.link",
					buildJsonObject { put("provider_calendar_id", calendar.providerCalendarId); put("event_id", event.id) },
				).isSuccess) {
					linkActionError = null
					linkingTarget = null
				} else linkActionError = "Unable to queue change"
				}
			},
			onDismiss = { linkActionError = null; linkingTarget = null },
		)
	}
	movingTarget?.let { event ->
		val link = event.calendarLink ?: return@let
		CalendarMoveTargetDialog(
			event = event,
			calendars =
				deviceCalendars.filter {
					it.isUsableLinkTarget() && it.providerCalendarId != link.providerCalendarId
				},
			error = linkActionError,
			onSelect = { calendar ->
				actionScope.launch {
				if (repository.mutate(
					"phone.calendar.move",
					buildJsonObject {
						put("link_id", link.id)
						put("provider_calendar_id", calendar.providerCalendarId)
					},
				).isSuccess) {
					linkActionError = null
					movingTarget = null
				} else linkActionError = "Unable to queue change"
				}
			},
			onDismiss = { linkActionError = null; movingTarget = null },
		)
	}
	managingLinkTarget?.let { event ->
		val link = event.calendarLink ?: return@let
		val calendar = deviceCalendars.firstOrNull { it.providerCalendarId == link.providerCalendarId }
		CalendarLinkManagementDialog(
			event = event,
			link = link,
			calendar = calendar,
			error = linkActionError,
			onDemote = {
				actionScope.launch {
				val queued =
					repository.mutateWithDraftUpdates(
						"phone.calendar.demote",
						buildJsonObject { put("link_id", link.id) },
						mapOf(eventDraftKey(event.id) to null, ACTIVE_EVENT_EDITOR_KEY to null),
					)
				if (queued.isSuccess) {
					editorTarget = ""
					managingLinkTarget = null
					linkActionError = null
				} else {
					linkActionError = "Unable to queue change"
				}
				}
			},
			onDetach = {
				linkActionError = null
				managingLinkTarget = null
				detachingTarget = event
			},
			onDismiss = {
				managingLinkTarget = null
				linkActionError = null
			},
		)
	}
	detachingTarget?.let { event ->
		val link = event.calendarLink ?: return@let
		AlertDialog(
			onDismissRequest = {
				detachingTarget = null
				linkActionError = null
			},
			title = { Text("Remove from Android?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text(
						"This deletes “${event.title}” from ${deviceCalendars.calendarName(link.providerCalendarId)}. The event remains in Clara.",
					)
					linkActionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(
					onClick = { actionScope.launch {
						val queued =
							repository.mutateWithDraftUpdates(
								"phone.calendar.detach",
								buildJsonObject { put("link_id", link.id) },
								mapOf(eventDraftKey(event.id) to null, ACTIVE_EVENT_EDITOR_KEY to null),
							)
						if (queued.isSuccess) {
							editorTarget = ""
							detachingTarget = null
							linkActionError = null
						} else {
							linkActionError = "Could not queue the Android removal"
						}
					} },
				) { Text("Remove from Android", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = {
				TextButton(onClick = {
					detachingTarget = null
					linkActionError = null
				}) { Text("Cancel") }
			},
		)
	}
}

private fun DeviceCalendarRow.isUsableLinkTarget(): Boolean = selected && available && writable

private fun List<DeviceCalendarRow>.calendarName(providerCalendarId: String): String =
	firstOrNull { it.providerCalendarId == providerCalendarId }?.displayName ?: "the Android calendar"

internal fun calendarLinkStatus(
	link: CalendarLinkRow,
	calendarName: String? = null,
): String =
	when {
		link.state == "conflict" -> "Needs a choice"
		link.ownership == "device_only" -> "Android · read-only in Clara"
		link.blockedReason == "calendar_read_only" -> "Linked · Android calendar is read-only"
		link.blockedReason == "calendar_unavailable" -> "Linked · Android calendar unavailable"
		link.state == "pending_create" -> "Adding to ${calendarName ?: "Android"}…"
		link.state == "pending_update" -> "Updating ${calendarName ?: "Android"}…"
		link.state == "pending_delete" -> "Deleting from ${calendarName ?: "Android"}…"
		else -> "Linked${calendarName?.let { " · $it" }.orEmpty()}"
	}

@Composable
private fun CalendarOwnershipDialog(
	event: EventRow,
	link: CalendarLinkRow,
	calendar: DeviceCalendarRow?,
	error: String?,
	onPromote: () -> Unit,
	onResolve: (String) -> Unit,
	onDismiss: () -> Unit,
) {
	if (link.state == "conflict") {
		val fields = link.conflictFields.map(::calendarConflictFieldLabel).joinToString().ifBlank { "the same event" }
		AlertDialog(
			onDismissRequest = onDismiss,
			title = { Text("Choose which change to keep") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text(calendarConflictMessage(link.conflictReason, fields))
					error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
					TextButton(onClick = { onResolve("android") }, modifier = Modifier.fillMaxWidth()) {
						Text("Keep Android", modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
					}
					TextButton(onClick = { onResolve("clara") }, modifier = Modifier.fillMaxWidth()) {
						Text("Keep Clara", modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
					}
					TextButton(onClick = { onResolve("duplicate") }, modifier = Modifier.fillMaxWidth()) {
						Column(Modifier.weight(1f)) {
							Text("Keep both", textAlign = TextAlign.Start)
							Text("Clara keeps a separate copy of its version.", style = MaterialTheme.typography.labelSmall)
						}
					}
				}
			},
			confirmButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
		)
		return
	}

	val canPromote = calendar?.isUsableLinkTarget() == true
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text(event.title) },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text(
					"This event comes from ${calendar?.displayName ?: "Android"}. Clara mirrors it without changing the phone calendar.",
				)
				if (event.description.isNotBlank()) Text(event.description, color = MaterialTheme.colorScheme.onSurfaceVariant)
				if (!canPromote) Text("This calendar is not currently writable.", color = MaterialTheme.colorScheme.onSurfaceVariant)
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = {
			if (canPromote) TextButton(onClick = onPromote) { Text("Link both ways") }
			else TextButton(onClick = onDismiss) { Text("Close") }
		},
		dismissButton = if (canPromote) ({ TextButton(onClick = onDismiss) { Text("Cancel") } }) else null,
	)
}

@Composable
private fun CalendarLinkTargetDialog(
	event: EventRow,
	calendars: List<DeviceCalendarRow>,
	error: String?,
	onSelect: (DeviceCalendarRow) -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Add “${event.title}” to Android") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
				Text("Choose the calendar Clara should keep linked.", color = MaterialTheme.colorScheme.onSurfaceVariant)
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				calendars.forEach { calendar ->
					TextButton(onClick = { onSelect(calendar) }, modifier = Modifier.fillMaxWidth()) {
						Text(calendar.displayName, modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
					}
				}
			}
		},
		confirmButton = {},
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
private fun CalendarMoveTargetDialog(
	event: EventRow,
	calendars: List<DeviceCalendarRow>,
	error: String?,
	onSelect: (DeviceCalendarRow) -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Move “${event.title}”") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
				Text("Choose its Android calendar.", color = MaterialTheme.colorScheme.onSurfaceVariant)
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				calendars.forEach { calendar ->
					TextButton(onClick = { onSelect(calendar) }, modifier = Modifier.fillMaxWidth()) {
						Text(calendar.displayName, modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
					}
				}
			}
		},
		confirmButton = {},
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
private fun CalendarLinkManagementDialog(
	event: EventRow,
	link: CalendarLinkRow,
	calendar: DeviceCalendarRow?,
	error: String?,
	onDemote: () -> Unit,
	onDetach: () -> Unit,
	onDismiss: () -> Unit,
) {
	val synchronized = link.state == "active"
	val canDeleteAndroidCopy = synchronized && link.providerEventId != null && calendar?.isUsableLinkTarget() == true
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Android linkage") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
				Text(event.title, style = MaterialTheme.typography.titleMedium)
				Text(
					calendarLinkStatus(link, calendar?.displayName),
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
				TextButton(onClick = onDemote, enabled = synchronized, modifier = Modifier.fillMaxWidth()) {
					Column(Modifier.weight(1f)) {
						Text("Let Android manage it", textAlign = TextAlign.Start)
						Text(
							"Keep the event visible in Clara, but stop writing Clara changes back.",
							style = MaterialTheme.typography.labelSmall,
						)
					}
				}
				TextButton(onClick = onDetach, enabled = canDeleteAndroidCopy, modifier = Modifier.fillMaxWidth()) {
					Column(Modifier.weight(1f)) {
						Text("Keep only in Clara", textAlign = TextAlign.Start)
						Text("Delete the Android copy after confirmation.", style = MaterialTheme.typography.labelSmall)
					}
				}
				if (!synchronized) {
					Text(
						"Wait for the current Android update to finish before changing ownership.",
						style = MaterialTheme.typography.labelSmall,
					)
				}
				if (synchronized && link.providerEventId != null && calendar?.isUsableLinkTarget() != true) {
					Text("The Android calendar is not currently writable.", style = MaterialTheme.typography.labelSmall)
				}
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onDismiss) { Text("Close") } },
	)
}

private fun calendarConflictFieldLabel(field: String): String =
	when (field) {
		"title" -> "title"
		"description" -> "notes"
		"dtstart" -> "start time"
		"dtend", "duration" -> "end time"
		"location" -> "location"
		"provider_calendar_id" -> "calendar"
		"rrule", "rdate", "exrule", "exdate" -> "recurrence"
		"attendees" -> "attendees"
		"reminders" -> "reminders"
		else -> field.replace('_', ' ')
	}

private fun calendarConflictMessage(reason: String?, fields: String): String =
	when (reason) {
		"deleted_on_android_changed_in_clara" -> "Android deleted this event after it changed in Clara. Choose whether to restore Clara's version or accept the deletion."
		"phone_calendar_write_failed" -> "Android could not apply Clara's change. Choose which version should remain."
		"device_only_changed_in_clara" -> "This Android-owned event was also changed in Clara. Choose which version should remain."
		else -> "Android and Clara both changed $fields. Nothing has been overwritten."
	}

@Composable
private fun MonthView(
	month: YearMonth,
	selected: LocalDate,
	events: List<EventRow>,
	todos: List<DatedTodoRow>,
	onMonth: (YearMonth) -> Unit,
	onSelect: (LocalDate) -> Unit,
	onEdit: (EventRow) -> Unit,
	onToggleTodo: (DatedTodoRow) -> Unit,
	truncated: Boolean,
) {
	Column(Modifier.fillMaxSize().padding(horizontal = 12.dp)) {
		Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
			IconButton(onClick = { onMonth(month.minusMonths(1)) }) { Icon(Icons.Outlined.ChevronLeft, "Previous month") }
			Text(
				"${month.month.getDisplayName(TextStyle.FULL, Locale.getDefault())} ${month.year}",
				style = MaterialTheme.typography.titleMedium,
				textAlign = TextAlign.Center,
				modifier = Modifier.weight(1f),
			)
			IconButton(onClick = { onMonth(month.plusMonths(1)) }) { Icon(Icons.Outlined.ChevronRight, "Next month") }
		}
		Row(Modifier.fillMaxWidth()) {
			listOf("M", "T", "W", "T", "F", "S", "S").forEach { Text(it, textAlign = TextAlign.Center, style = MaterialTheme.typography.labelSmall, modifier = Modifier.weight(1f)) }
		}
		val leading = month.atDay(1).dayOfWeek.value - 1
		LazyVerticalGrid(columns = GridCells.Fixed(7), modifier = Modifier.fillMaxWidth().height(300.dp)) {
			items(leading) { Spacer(Modifier.aspectRatio(1f)) }
			items(month.lengthOfMonth()) { index ->
				val day = month.atDay(index + 1)
				val eventCount = events.count { it.start.toLocalDate() == day }
				val todoCount = todos.count { it.due.toLocalDate() == day }
				Surface(
					shape = MaterialTheme.shapes.small,
					color = if (day == selected) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surface,
					modifier = Modifier.aspectRatio(1f).padding(2.dp).clickable { onSelect(day) },
				) {
					Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
						Text("${day.dayOfMonth}", style = MaterialTheme.typography.bodyMedium)
						if (eventCount + todoCount > 0) {
							Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
								if (eventCount > 0) CalendarCount(eventCount, MaterialTheme.colorScheme.primary, "events")
								if (todoCount > 0) CalendarCount(todoCount, LocalCatppuccinColors.current.yellow, "todos")
							}
						}
					}
				}
			}
		}
		Text(selected.format(DateTimeFormatter.ofPattern("EEEE, d MMMM")), style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(vertical = 8.dp))
		LazyColumn(modifier = Modifier.weight(1f)) {
			val dayItems = calendarAgendaRows(events, todos).filter { it.start.toLocalDate() == selected }
			items(dayItems, key = { it.key }) { item ->
				item.event?.let { event -> EventCard(event, onEdit = { onEdit(event) }) }
				item.todo?.let { todo -> TodoCalendarCard(todo, onToggle = { onToggleTodo(todo) }) }
			}
		}
		if (truncated) Text("Some recurring occurrences could not be shown", style = MaterialTheme.typography.labelSmall)
	}
}

@Composable
private fun CalendarCount(count: Int, color: androidx.compose.ui.graphics.Color, label: String) {
	Row(
		horizontalArrangement = Arrangement.spacedBy(2.dp),
		verticalAlignment = Alignment.CenterVertically,
		modifier = Modifier.semantics { contentDescription = "$count $label" },
	) {
		Box(Modifier.size(5.dp).background(color, MaterialTheme.shapes.extraSmall))
		if (count > 1) Text("$count", style = MaterialTheme.typography.labelSmall, color = color)
	}
}

@Composable
private fun AgendaView(
	events: List<EventRow>,
	todos: List<DatedTodoRow>,
	onEdit: (EventRow) -> Unit,
	onDelete: (EventRow) -> Unit,
	onToggleTodo: (DatedTodoRow) -> Unit,
	onShowLater: () -> Unit,
	truncated: Boolean,
) {
	val upcoming = calendarAgendaRows(events, todos).filter { it.start.toLocalDate() >= LocalDate.now() }
	LazyColumn(Modifier.fillMaxSize().padding(horizontal = 12.dp)) {
		if (upcoming.isEmpty()) item { Text("Your calendar is clear", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(24.dp)) }
		items(upcoming, key = { it.key }) { item ->
			item.event?.let { event -> EventCard(event, { onEdit(event) }, { onDelete(event) }) }
			item.todo?.let { todo -> TodoCalendarCard(todo, onToggle = { onToggleTodo(todo) }) }
		}
		if (truncated) item { Text("Some recurring occurrences could not be shown", style = MaterialTheme.typography.labelSmall) }
		item {
			TextButton(onClick = onShowLater, modifier = Modifier.fillMaxWidth()) { Text("Show later events") }
		}
		item { Spacer(Modifier.padding(bottom = 80.dp)) }
	}
}

internal data class CalendarAgendaRow(
	val key: String,
	val start: LocalDateTime,
	val event: EventRow? = null,
	val todo: DatedTodoRow? = null,
)

internal fun calendarAgendaRows(events: List<EventRow>, todos: List<DatedTodoRow>): List<CalendarAgendaRow> =
	(events.map { CalendarAgendaRow(it.occurrenceKey, it.start, event = it) } +
		todos.map { CalendarAgendaRow("todo:${it.id}", it.due, todo = it) }).sortedWith(
		compareBy<CalendarAgendaRow> { it.start }.thenBy { it.key },
	)

@Composable
private fun TodoCalendarCard(todo: DatedTodoRow, onToggle: () -> Unit) {
	val blockedExplanation = todo.blockedExplanation()
	Column(
		Modifier
			.fillMaxWidth()
			.alpha(if (todo.blocked) 0.58f else 1f)
			.then(if (todo.blocked) Modifier else Modifier.clickable(onClick = onToggle))
			.semantics { if (blockedExplanation != null) stateDescription = blockedExplanation },
	) {
		Row(
			modifier = Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(vertical = 6.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			Checkbox(
				checked = todo.done,
				onCheckedChange = { onToggle() },
				enabled = !todo.blocked,
				modifier = Modifier.semantics {
					contentDescription =
						if (blockedExplanation != null) {
							"Complete ${todo.title}, ${blockedExplanation.replaceFirstChar(Char::lowercase)}"
						} else {
							"${if (todo.done) "Reopen" else "Complete"} ${todo.title}"
						}
				},
			)
			Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
				Text(
					todo.title,
					style = MaterialTheme.typography.bodyLarge,
					fontWeight = FontWeight.Medium,
					textDecoration = if (todo.done) TextDecoration.LineThrough else null,
				)
				Text(
					if (todo.allDay) todo.due.toLocalDate().format(DateTimeFormatter.ofPattern("EEE, d MMM")) + " · due" else todo.due.format(DateTimeFormatter.ofPattern("EEE, d MMM · HH:mm")) + " · due",
					style = MaterialTheme.typography.labelMedium,
					color = LocalCatppuccinColors.current.yellow,
				)
				blockedExplanation?.let {
					Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
				}
			}
		}
		HorizontalDivider(
			modifier = Modifier.padding(start = 48.dp),
			thickness = 0.5.dp,
			color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
		)
	}
}

@Composable
private fun EventCard(
	event: EventRow,
	onEdit: () -> Unit,
	onDelete: (() -> Unit)? = null,
) {
	val canEdit = event.calendarLink?.ownership != "device_only" && event.calendarLink?.state != "conflict"
	Column(Modifier.fillMaxWidth().clickable(onClick = onEdit)) {
		Row(
			modifier = Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(start = 4.dp, top = 8.dp, bottom = 8.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
				Text(event.title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
				Text(
					if (event.allDay) event.start.toLocalDate().format(DateTimeFormatter.ofPattern("EEE, d MMM")) + " · all day" else event.start.format(DateTimeFormatter.ofPattern("EEE, d MMM · HH:mm")),
					style = MaterialTheme.typography.labelMedium,
					color = MaterialTheme.colorScheme.primary,
				)
				if (event.location.isNotBlank()) Text(event.location, style = MaterialTheme.typography.bodyMedium)
				if (event.attendees.isNotEmpty()) {
					Text("${event.attendees.size} attendee${if (event.attendees.size == 1) "" else "s"}", style = MaterialTheme.typography.labelSmall)
				}
				if (event.recurrence != null) Text("Repeats ${event.recurrence}", style = MaterialTheme.typography.labelSmall)
				else if (event.isSeries) Text("Repeats on custom dates", style = MaterialTheme.typography.labelSmall)
				event.reminderMinutesBefore?.let { Text(calendarReminderLabel(it, event.allDay), style = MaterialTheme.typography.labelSmall) }
				if (!event.allDay) Text(event.timeZone, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
				event.calendarLink?.let { link ->
					Text(
						calendarLinkStatus(link),
						style = MaterialTheme.typography.labelSmall,
						color = if (link.state == "conflict") MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
			}
			if (canEdit) IconButton(onClick = onEdit) { Icon(Icons.Outlined.Edit, contentDescription = "Edit ${event.title}") }
			if (canEdit) onDelete?.let { delete -> IconButton(onClick = delete) { Icon(Icons.Outlined.DeleteOutline, contentDescription = "Delete ${event.title}") } }
		}
		HorizontalDivider(
			modifier = Modifier.padding(start = 4.dp),
			thickness = 0.5.dp,
			color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
		)
	}
}

private fun eventEnd(event: EventRow): LocalDateTime =
	runCatching { event.start.plus(Duration.parse(event.duration)) }.getOrDefault(event.start)

@Composable
private fun EventDateTimeRow(
	label: String,
	value: String,
	allDay: Boolean,
	pickDate: (LocalDate?, (LocalDate) -> Unit) -> Unit,
	pickTime: (LocalTime?, (LocalTime) -> Unit) -> Unit,
	onValue: (String) -> Unit,
) {
	val parsed = parseEventDate(value, allDay)
	Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
		Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
		TextButton(
			onClick = {
				pickDate(parsed?.toLocalDate()) { date ->
					val next = LocalDateTime.of(date, parsed?.toLocalTime() ?: LocalTime.of(9, 0))
					onValue(if (allDay) date.format(eventDate) else next.format(eventDateTime))
				}
			},
			modifier = Modifier.semantics { contentDescription = "$label date" },
		) { Text(parsed?.toLocalDate()?.format(eventDate) ?: "Choose date") }
		if (!allDay) {
			TextButton(
				onClick = {
					pickTime(parsed?.toLocalTime()) { time ->
						val next = LocalDateTime.of(parsed?.toLocalDate() ?: LocalDate.now(), time)
						onValue(next.format(eventDateTime))
					}
				},
				modifier = Modifier.semantics { contentDescription = "$label time" },
			) { Text(parsed?.toLocalTime()?.format(DateTimeFormatter.ofPattern("HH:mm")) ?: "Choose time") }
		}
	}
}

@Composable
private fun EventEditor(
	initial: EventDraft,
	isNew: Boolean,
	isSeries: Boolean,
	pickDate: (LocalDate?, (LocalDate) -> Unit) -> Unit,
	pickTime: (LocalTime?, (LocalTime) -> Unit) -> Unit,
	onDraft: suspend (EventDraft) -> Boolean,
	operationError: String?,
	onClose: (EventDraft) -> Unit,
	onDiscard: () -> Unit,
	onSave: (EventDraft) -> Unit,
	linkStatus: String? = null,
	onManageAndroid: (() -> Unit)? = null,
	onLinkToAndroid: (() -> Unit)? = null,
	onMoveToAndroid: (() -> Unit)? = null,
) {
	var draft by remember(initial) { mutableStateOf(initial) }
	var choosingTimeZone by remember { mutableStateOf(false) }
	val error = draft.validationError()
	val attendeeLabels = calendarAttendeeLabels(draft.metadata)
	val organizer = draft.metadata.objectValue("androidCalendar")?.string("organizer")
	val providerReminders = calendarProviderReminderMinutes(draft.metadata)
	fun updateDraft(value: EventDraft): Boolean {
		draft = value
		clara.app.ui.DurableUiWrites.launch { onDraft(value) }
		return true
	}
	AlertDialog(
		onDismissRequest = { onClose(draft) },
		title = { Text(if (isNew) "New event" else if (isSeries) "Edit series" else "Edit event") },
		text = {
			Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(9.dp)) {
				operationError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
				linkStatus?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) }
				onManageAndroid?.let { manage ->
					TextButton(onClick = manage, enabled = draft == initial, modifier = Modifier.fillMaxWidth()) {
						Text("Manage Android linkage", modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
					}
					if (draft != initial) Text("Save or discard event changes before changing linkage.", style = MaterialTheme.typography.labelSmall)
				}
				onLinkToAndroid?.let { link ->
					TextButton(onClick = link, modifier = Modifier.fillMaxWidth()) {
						Text("Add to Android calendar", modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
					}
				}
				onMoveToAndroid?.let { move ->
					TextButton(onClick = move, modifier = Modifier.fillMaxWidth()) {
						Text("Move to another Android calendar", modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
					}
				}
				OutlinedTextField(draft.title, { updateDraft(draft.copy(title = it)) }, label = { Text("Title") }, modifier = Modifier.fillMaxWidth())
				OutlinedTextField(draft.description, { updateDraft(draft.copy(description = it)) }, label = { Text("Notes") }, modifier = Modifier.fillMaxWidth())
				Row(verticalAlignment = Alignment.CenterVertically) {
					Checkbox(
						checked = draft.allDay,
						onCheckedChange = { checked ->
							updateDraft(draft.copy(
								allDay = checked,
								start = if (checked) draft.start.take(10) else draft.start.take(10) + " 09:00",
								end = if (checked) draft.end.take(10) else draft.end.take(10) + " 10:00",
							))
						},
					)
					Text("All day")
				}
				EventDateTimeRow(
					label = "Starts",
					value = draft.start,
					allDay = draft.allDay,
					pickDate = pickDate,
					pickTime = pickTime,
					onValue = { updateDraft(draft.copy(start = it)) },
				)
				EventDateTimeRow(
					label = "Ends",
					value = draft.end,
					allDay = draft.allDay,
					pickDate = pickDate,
					pickTime = pickTime,
					onValue = { updateDraft(draft.copy(end = it)) },
				)
				if (!draft.allDay) {
					Text("Time zone", style = MaterialTheme.typography.labelMedium)
					TextButton(
						onClick = { choosingTimeZone = true },
						modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Change time zone from ${draft.timeZone}" },
					) {
						Text(draft.timeZone, modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
						Text("Change")
					}
				}
				OutlinedTextField(draft.location, { updateDraft(draft.copy(location = it)) }, label = { Text("Location") }, modifier = Modifier.fillMaxWidth())
				if (organizer != null || attendeeLabels.isNotEmpty()) {
					Text("People", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
					organizer?.let { Text("Organizer · $it", style = MaterialTheme.typography.bodyMedium) }
					attendeeLabels.forEach { attendee -> Text(attendee, style = MaterialTheme.typography.bodyMedium) }
					Text("Attendee changes remain managed by the Android calendar provider.", style = MaterialTheme.typography.labelSmall)
				}
				ScheduleChoiceRow(
					label = "Repeat",
					value = recurrenceChoices.firstOrNull { it.first == draft.recurrence }?.second ?: "Custom schedule",
					choices = recurrenceChoices + if (draft.recurrence == "custom") listOf("custom" to "Custom schedule") else emptyList(),
					onSelected = { updateDraft(draft.copy(recurrence = it)) },
				)
				if (draft.recurrence !in setOf("none", "custom")) {
					ScheduleNumberRow(
						label = "Every",
						value = draft.recurrenceInterval,
						valueLabel = recurrenceIntervalLabel(draft.recurrence, draft.recurrenceInterval),
						onValue = { updateDraft(draft.copy(recurrenceInterval = it)) },
						maximum = Int.MAX_VALUE,
					)
					ScheduleChoiceRow(
						label = "Ends",
						value =
							when (draft.recurrenceEnd) {
								"count" -> "After ${draft.recurrenceCount ?: 2} occurrences"
								"until" -> draft.recurrenceUntil.ifBlank { "On a date" }
								else -> "Never"
							},
						choices = listOf("never" to "Never", "count" to "After a number of occurrences", "until" to "On a date"),
						onSelected = {
							updateDraft(
								draft.copy(
									recurrenceEnd = it,
									recurrenceCount = if (it == "count") draft.recurrenceCount ?: 2 else null,
									recurrenceUntil = if (it == "until") draft.recurrenceUntil else "",
								),
							)
						},
					)
					if (draft.recurrenceEnd == "count") {
						ScheduleNumberRow(
							label = "Occurrences",
							value = draft.recurrenceCount ?: 2,
							valueLabel = (draft.recurrenceCount ?: 2).toString(),
							onValue = { updateDraft(draft.copy(recurrenceCount = it)) },
							maximum = Int.MAX_VALUE,
						)
					}
					if (draft.recurrenceEnd == "until") {
						TextButton(
							onClick = {
								val current = runCatching { LocalDate.parse(draft.recurrenceUntil, eventDate) }.getOrNull()
								pickDate(current) { updateDraft(draft.copy(recurrenceUntil = it.format(eventDate))) }
							},
							modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Repeat through ${draft.recurrenceUntil.ifBlank { "date not chosen" }}" },
						) {
							Text(draft.recurrenceUntil.ifBlank { "Choose repeat end date" }, modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
						}
					}
				}
				draft.originalRecurrence?.let { original ->
					if (original.keys.any { it !in setOf("@type", "frequency", "interval", "count", "until") } && original.string("frequency") == draft.recurrence) {
						Text("Advanced recurrence details will be preserved", style = MaterialTheme.typography.labelSmall)
					}
				}
				if (draft.originalCustomRecurrence && draft.recurrence == "custom") {
					Text("Android's custom recurrence dates will be preserved", style = MaterialTheme.typography.labelSmall)
				}
				ScheduleChoiceRow(
					label = "Reminder",
					value = calendarReminderChoices(draft.allDay).firstOrNull { it.first == draft.reminderMinutesBefore }?.second ?: "${draft.reminderMinutesBefore} min",
					choices = calendarReminderChoices(draft.allDay).map { (minutes, label) -> (minutes?.toString() ?: "off") to label },
					onSelected = { value -> updateDraft(draft.copy(reminderMinutesBefore = value.takeUnless { it == "off" }?.toInt())) },
				)
				if (providerReminders.size > 1 && draft.reminderMinutesBefore == providerReminders.firstOrNull()) {
					Text(
						"${providerReminders.size - 1} additional Android reminder${if (providerReminders.size == 2) " is" else "s are"} preserved.",
						style = MaterialTheme.typography.labelSmall,
					)
				}
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { Button(onClick = { onSave(draft) }, enabled = error == null) { Text("Save") } },
		dismissButton = { TextButton(onClick = onDiscard) { Text("Discard") } },
	)
	if (choosingTimeZone) {
		TimeZonePicker(
			selected = draft.timeZone,
			onSelect = { if (updateDraft(draft.copy(timeZone = it))) choosingTimeZone = false },
			onDismiss = { choosingTimeZone = false },
		)
	}
}

internal fun availableTimeZones(
	query: String,
	localZone: String = ZoneId.systemDefault().id,
): List<String> {
	val needle = query.trim().lowercase()
	return ZoneId.getAvailableZoneIds()
		.asSequence()
		.filter { needle.isEmpty() || it.lowercase().contains(needle) }
		.sortedWith(compareBy<String> { if (it == localZone) 0 else if (it == "UTC") 1 else 2 }.thenBy { it })
		.take(100)
		.toList()
}

@Composable
private fun TimeZonePicker(
	selected: String,
	onSelect: (String) -> Unit,
	onDismiss: () -> Unit,
) {
	var query by rememberSaveable { mutableStateOf("") }
	val zones = remember(query) { availableTimeZones(query) }
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Choose time zone") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				OutlinedTextField(
					value = query,
					onValueChange = { query = it },
					label = { Text("Search cities or regions") },
					modifier = Modifier.fillMaxWidth(),
				)
				LazyColumn(Modifier.height(300.dp)) {
					items(zones, key = { it }) { zone ->
						TextButton(
							onClick = { onSelect(zone) },
							modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Use time zone $zone" },
						) {
							Text(zone, modifier = Modifier.weight(1f), textAlign = TextAlign.Start)
							if (zone == selected) Text("Current", style = MaterialTheme.typography.labelSmall)
						}
					}
				}
			}
		},
		confirmButton = {},
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

internal fun storedEventDraft(draft: EventDraft): String =
	buildJsonObject {
		put("title", draft.title)
		put("description", draft.description)
		put("allDay", draft.allDay)
		put("start", draft.start)
		put("end", draft.end)
		put("recurrence", draft.recurrence)
		put("recurrenceInterval", draft.recurrenceInterval)
		put("recurrenceEnd", draft.recurrenceEnd)
		if (draft.recurrenceCount != null) put("recurrenceCount", draft.recurrenceCount)
		put("recurrenceUntil", draft.recurrenceUntil)
		put("originalRecurrence", draft.originalRecurrence ?: JsonNull)
		put("originalCustomRecurrence", draft.originalCustomRecurrence)
		put("location", draft.location)
		put("timeZone", draft.timeZone)
		if (draft.reminderMinutesBefore != null) put("reminderMinutesBefore", draft.reminderMinutesBefore)
		put("metadata", draft.metadata)
	}.toString()

internal fun parseStoredEventDraft(value: String?): EventDraft? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		val originalRecurrence = row.objectValue("originalRecurrence")
		EventDraft(
			title = row.string("title").orEmpty(),
			description = row.string("description").orEmpty(),
			allDay = row.bool("allDay") ?: false,
			start = row.string("start").orEmpty(),
			end = row.string("end").orEmpty(),
			recurrence = row.string("recurrence") ?: "none",
			recurrenceInterval = row.int("recurrenceInterval") ?: originalRecurrence?.int("interval") ?: 1,
			recurrenceEnd =
				row.string("recurrenceEnd")
					?: when {
						originalRecurrence?.int("count") != null -> "count"
						originalRecurrence?.string("until") != null -> "until"
						else -> "never"
					},
			recurrenceCount = row.int("recurrenceCount") ?: originalRecurrence?.int("count"),
			recurrenceUntil = row.string("recurrenceUntil") ?: originalRecurrence?.string("until")?.take(10).orEmpty(),
			originalRecurrence = originalRecurrence,
			originalCustomRecurrence = row.bool("originalCustomRecurrence") ?: false,
			location = row.string("location").orEmpty(),
			timeZone = row.string("timeZone") ?: ZoneId.systemDefault().id,
			reminderMinutesBefore = row.int("reminderMinutesBefore"),
			metadata = row.objectValue("metadata") ?: JsonObject(emptyMap()),
		)
	}.getOrNull()

internal fun upgradeStoredEventDraft(
	restored: EventDraft,
	event: EventRow?,
): EventDraft {
	val customSeries = event?.isSeries == true && event.recurrenceRule == null
	return restored.copy(
		recurrence =
			if (customSeries && !restored.originalCustomRecurrence && restored.recurrence == "none") {
				"custom"
			} else {
				restored.recurrence
			},
		originalRecurrence = restored.originalRecurrence ?: event?.recurrenceRule,
		originalCustomRecurrence = restored.originalCustomRecurrence || customSeries,
		recurrenceInterval =
			if (restored.originalRecurrence == null) event?.recurrenceRule?.int("interval") ?: restored.recurrenceInterval else restored.recurrenceInterval,
		recurrenceEnd =
			if (restored.originalRecurrence == null) {
				when {
					event?.recurrenceRule?.int("count") != null -> "count"
					event?.recurrenceRule?.string("until") != null -> "until"
					else -> restored.recurrenceEnd
				}
			} else {
				restored.recurrenceEnd
			},
		recurrenceCount =
			if (restored.originalRecurrence == null) event?.recurrenceRule?.int("count") ?: restored.recurrenceCount else restored.recurrenceCount,
		recurrenceUntil =
			if (restored.originalRecurrence == null) event?.recurrenceRule?.string("until")?.take(10) ?: restored.recurrenceUntil else restored.recurrenceUntil,
	)
}

private fun eventDraftKey(id: Int?): String = "event:${id ?: "new"}"

private const val NEW_EVENT_TARGET = "new"
private const val ACTIVE_EVENT_EDITOR_KEY = "event:active-editor"

private fun calendarReminderChoices(allDay: Boolean): List<Pair<Int?, String>> =
	listOf(null to "Off", 0 to if (allDay) "That morning" else "At time", 10 to "10 min", 60 to "1 hour", 1440 to "1 day")

private fun calendarReminderLabel(minutes: Int, allDay: Boolean): String =
	when (minutes) {
		0 -> if (allDay) "Reminder that morning" else "Reminder at start"
		60 -> "Reminder 1 hour before"
		1440 -> "Reminder 1 day before"
		else -> "Reminder $minutes min before"
	}
