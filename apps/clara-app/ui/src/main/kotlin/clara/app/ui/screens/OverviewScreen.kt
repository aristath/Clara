package clara.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CheckCircleOutline
import androidx.compose.material.icons.outlined.CloudDone
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.PlayCircleOutline
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.ui.components.QuietCard
import clara.app.ui.model.bool
import clara.app.ui.model.int
import clara.app.ui.model.long
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class OverviewTodo(
	val id: Int,
	val title: String,
	val dueAt: LocalDateTime,
	val overdue: Boolean,
)

data class OverviewEvent(
	val id: Int,
	val title: String,
	val startsAt: LocalDateTime,
	val allDay: Boolean,
	val location: String,
)

data class OverviewRun(
	val id: String,
	val sessionId: String?,
	val title: String,
	val summary: String,
	val updatedAt: Long,
)

data class OverviewSnapshot(
	val profileLabel: String,
	val profileId: String,
	val llmHealthy: Boolean?,
	val model: String,
	val openTodos: Int,
	val dueTodos: Int,
	val upcomingEvents: Int,
	val dueWork: List<OverviewTodo>,
	val nextEvents: List<OverviewEvent>,
	val currentRun: OverviewRun?,
	val latestActivity: ActivityRow?,
)

fun buildOverviewSnapshot(
	profile: JsonObject?,
	health: JsonObject?,
	settings: JsonObject?,
	todos: List<JsonObject>,
	events: List<JsonObject>,
	runs: List<JsonObject> = emptyList(),
	sessions: List<JsonObject> = emptyList(),
	activity: List<ActivityRow> = emptyList(),
	now: LocalDateTime = LocalDateTime.now(),
): OverviewSnapshot {
	val open =
		todos.filterNot {
			it.bool("done") == true || it.long("archived_at", "archivedAt") != null || it.bool("archived") == true
		}
	val dueWork =
		open.mapNotNull { row ->
			val dueValue = row.objectValue("due_at", "dueAt") ?: return@mapNotNull null
			val dueAt = parseOverviewDateTime(dueValue) ?: return@mapNotNull null
			if (dueAt.toLocalDate().isAfter(now.toLocalDate())) return@mapNotNull null
			OverviewTodo(
				id = row.int("id") ?: return@mapNotNull null,
				title = row.string("title") ?: "Untitled",
				dueAt = dueAt,
				overdue =
					dueAt.toLocalDate().isBefore(now.toLocalDate()) ||
						((dueValue.int("hour") != null || dueValue.int("minute") != null) && dueAt.isBefore(now)),
			)
		}.sortedBy { it.dueAt }
	val nextEvents =
		events.mapNotNull { row ->
			val startsAt = parseOverviewDateTime(row.objectValue("at")) ?: return@mapNotNull null
			if (startsAt.toLocalDate().isBefore(now.toLocalDate())) return@mapNotNull null
			OverviewEvent(
				id = row.int("id") ?: return@mapNotNull null,
				title = row.string("title") ?: "Untitled",
				startsAt = startsAt,
				allDay = row.bool("all_day", "allDay") ?: false,
				location = row.objectValue("metadata")?.string("location").orEmpty(),
			)
		}.sortedBy { it.startsAt }
	val sessionNames = sessions.associate { it.string("id").orEmpty() to (it.string("name") ?: "Chat") }
	val currentRun =
		runs
			.filter { it.string("status") == "running" }
			.maxByOrNull { it.long("updated_at", "updatedAt") ?: 0L }
			?.let { row ->
				val sessionId = row.string("ref_id", "refId")
				OverviewRun(
					id = row.string("id") ?: return@let null,
					sessionId = sessionId,
					title = sessionId?.let(sessionNames::get) ?: row.string("title") ?: "Clara is working",
					summary = row.string("summary") ?: "Working on your latest message",
					updatedAt = row.long("updated_at", "updatedAt") ?: 0L,
				)
			}
	return OverviewSnapshot(
		profileLabel = profile?.string("label") ?: "Clara user",
		profileId = profile?.string("id").orEmpty(),
		llmHealthy = health?.objectValue("llm")?.bool("ok"),
		model = settings?.string("defaultModel") ?: "No model selected",
		openTodos = open.size,
		dueTodos = dueWork.size,
		upcomingEvents = nextEvents.size,
		dueWork = dueWork.take(3),
		nextEvents = nextEvents.take(3),
		currentRun = currentRun,
		latestActivity = activity.filterNot { it.type in OVERVIEW_IGNORED_ACTIVITY }.maxByOrNull { it.seq },
	)
}

@Composable
fun OverviewScreen(
	repository: ClaraRepository,
	onOpenChat: (String?) -> Unit = {},
	onOpenCalendar: () -> Unit = {},
	onOpenTodos: () -> Unit = {},
) {
	val connection by repository.connection.collectAsState()
	val mirrorRevision by repository.revision.collectAsState()
	var refresh by remember { mutableIntStateOf(0) }
	var profile by remember { mutableStateOf<JsonObject?>(null) }
	var health by remember { mutableStateOf<JsonObject?>(null) }
	var settings by remember { mutableStateOf<JsonObject?>(null) }
	var activity by remember { mutableStateOf<List<ActivityRow>>(emptyList()) }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }
	val todos by remember(repository) { repository.observeRows("todos") }.collectAsState(initial = emptyList())
	val events by remember(repository) { repository.observeRows("events") }.collectAsState(initial = emptyList())
	val runs by remember(repository) { repository.observeRows("runs") }.collectAsState(initial = emptyList())
	val sessions by remember(repository) { repository.observeRows("sessions") }.collectAsState(initial = emptyList())

	LaunchedEffect(refresh) {
		loading = true
		error = null
		val profileResult = repository.read("profile.get")
		val healthResult = repository.read("health.get")
		val settingsResult = repository.read("settings.get")
		val activityResult = repository.read("activity.list", buildJsonObject { put("limit", 40) })
		profile = profileResult.getOrNull() as? JsonObject
		health = healthResult.getOrNull() as? JsonObject
		settings = settingsResult.getOrNull() as? JsonObject
		activity = parseActivity(activityResult.getOrNull() as? JsonObject)
		error =
			listOf(profileResult, healthResult, settingsResult, activityResult)
				.firstOrNull { it.isFailure }
				?.exceptionOrNull()
				?.message
		loading = false
	}

	val snapshot =
		remember(profile, health, settings, activity, mirrorRevision, todos, events, runs, sessions) {
			buildOverviewSnapshot(
				profile = profile,
				health = health,
				settings = settings,
				todos = todos,
				events = events,
				runs = runs,
				sessions = sessions,
				activity = activity,
			)
		}
	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		item {
			Row(
				Modifier.fillMaxWidth().padding(top = 12.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				Column(Modifier.weight(1f)) {
					Text("Hello, ${snapshot.profileLabel}", style = MaterialTheme.typography.headlineSmall)
					if (snapshot.profileId.isNotBlank()) {
						Text(snapshot.profileId, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
					}
				}
				TextButton(onClick = { refresh += 1 }, enabled = !loading) { Text(if (loading) "Reading…" else "Refresh") }
			}
		}
		error?.let { message ->
			item { Text("Some live details are unavailable: $message", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error) }
		}
		snapshot.currentRun?.let { run ->
			item {
				QuietCard(onClick = { onOpenChat(run.sessionId) }) {
					Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
						Icon(Icons.Outlined.PlayCircleOutline, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
						Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
							Text("CLARA IS WORKING", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
							Text(run.title, style = MaterialTheme.typography.titleMedium)
							Text(run.summary, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
						}
						Text("Open", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
					}
				}
			}
		} ?: snapshot.latestActivity?.let { event ->
			item {
				QuietCard {
					Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
						Text("LATEST ACTIVITY", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
						Text(activityLabel(event.type), style = MaterialTheme.typography.titleMedium)
						Text(event.detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
					}
				}
			}
		}
		item {
			OverviewFact(
				icon = if (connection.connected) Icons.Outlined.CloudDone else Icons.Outlined.Memory,
				label = "Box health",
				value =
					when (snapshot.llmHealthy) {
						true -> "Clara is ready"
						false -> "Model needs attention"
						null -> "Health unavailable"
					},
				detail = "${snapshot.model} · ${if (connection.connected) formatSyncTime(connection.lastSyncAt) else "available offline"}",
			)
		}
		item {
			OverviewSectionHeading("Needs attention", snapshot.dueTodos, "All todos", onOpenTodos)
		}
		if (snapshot.dueWork.isEmpty()) {
			item { OverviewEmpty("Nothing is due today", "Open work: ${snapshot.openTodos}") }
		} else {
			items(snapshot.dueWork, key = { "todo-${it.id}" }) { todo ->
				QuietCard(onClick = onOpenTodos) {
					OverviewListRow(
						icon = Icons.Outlined.CheckCircleOutline,
						title = todo.title,
						detail = if (todo.overdue) "Overdue · ${formatOverviewDateTime(todo.dueAt, false)}" else "Due ${formatOverviewDateTime(todo.dueAt, false)}",
					)
				}
			}
		}
		item {
			OverviewSectionHeading("Next on calendar", snapshot.upcomingEvents, "Calendar", onOpenCalendar)
		}
		if (snapshot.nextEvents.isEmpty()) {
			item { OverviewEmpty("Your calendar is clear", "No upcoming events on this device") }
		} else {
			items(snapshot.nextEvents, key = { "event-${it.id}" }) { event ->
				QuietCard(onClick = onOpenCalendar) {
					OverviewListRow(
						icon = Icons.Outlined.CalendarMonth,
						title = event.title,
						detail = listOf(formatOverviewDateTime(event.startsAt, event.allDay), event.location.takeIf(String::isNotBlank)).filterNotNull().joinToString(" · "),
					)
				}
			}
		}
		item { Spacer(Modifier.padding(bottom = 12.dp)) }
	}
}

@Composable
private fun OverviewSectionHeading(
	title: String,
	count: Int,
	action: String,
	onAction: () -> Unit,
) {
	Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
		Text(title, style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
		Text("$count", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
		TextButton(onClick = onAction) { Text(action) }
	}
}

@Composable
private fun OverviewListRow(
	icon: ImageVector,
	title: String,
	detail: String,
) {
	Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
		Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
		Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
			Text(title, style = MaterialTheme.typography.titleMedium)
			Text(detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
	}
}

@Composable
private fun OverviewEmpty(
	title: String,
	detail: String,
) {
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
			Text(title, style = MaterialTheme.typography.titleMedium)
			Text(detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
	}
}

@Composable
private fun OverviewFact(
	icon: ImageVector,
	label: String,
	value: String,
	detail: String,
) {
	QuietCard {
		Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
			Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
			Column(Modifier.weight(1f)) {
				Text(label, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
				Text(value, style = MaterialTheme.typography.titleMedium)
				Text(detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
		}
	}
}

private fun parseOverviewDateTime(value: JsonObject?): LocalDateTime? {
	value ?: return null
	return runCatching {
		LocalDateTime.of(
			value.int("year") ?: return null,
			value.int("month") ?: return null,
			value.int("day") ?: return null,
			value.int("hour") ?: 0,
			value.int("minute") ?: 0,
		)
	}.getOrNull()
}

private fun formatOverviewDateTime(
	value: LocalDateTime,
	allDay: Boolean,
): String = value.format(DateTimeFormatter.ofPattern(if (allDay) "EEE d MMM" else "EEE d MMM, HH:mm"))

private fun activityLabel(type: String): String =
	when (type) {
		"chat.started" -> "Chat started"
		"chat.finished" -> "Chat finished"
		"chat.cancelled" -> "Chat stopped"
		"chat.failed" -> "Chat needs attention"
		"tool.call.started" -> "Clara is using a tool"
		"tool.call.finished" -> "Tool finished"
		"autonomy.started" -> "Autonomous work started"
		"autonomy.finished" -> "Autonomous work finished"
		else -> type.replace('.', ' ').replace('_', ' ').replaceFirstChar { it.uppercase() }
	}

private fun formatSyncTime(timestamp: Long): String {
	if (timestamp <= 0) return "waiting for first sync"
	return "synced " + DateTimeFormatter.ofPattern("d MMM, HH:mm").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(timestamp))
}

private val OVERVIEW_IGNORED_ACTIVITY = setOf("system.heartbeat", "llm.token", "tool.call.delta")
