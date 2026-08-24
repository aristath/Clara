package clara.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CheckCircleOutline
import androidx.compose.material.icons.outlined.CloudDone
import androidx.compose.material.icons.outlined.Memory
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
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class OverviewSnapshot(
	val profileLabel: String,
	val profileId: String,
	val llmHealthy: Boolean?,
	val model: String,
	val openTodos: Int,
	val dueTodos: Int,
	val upcomingEvents: Int,
)

fun buildOverviewSnapshot(
	profile: JsonObject?,
	health: JsonObject?,
	settings: JsonObject?,
	todos: List<JsonObject>,
	events: List<JsonObject>,
	today: LocalDate = LocalDate.now(),
): OverviewSnapshot {
	val open = todos.filterNot { it.bool("done") == true }
	val due =
		open.count { row ->
			val at = row.objectValue("due_at", "dueAt") ?: return@count false
			val date =
				runCatching {
					LocalDate.of(
						at.string("year")?.toInt() ?: return@count false,
						at.string("month")?.toInt() ?: return@count false,
						at.string("day")?.toInt() ?: return@count false,
					)
				}.getOrNull() ?: return@count false
			date <= today
		}
	val upcoming =
		events.count { row ->
			val at = row.objectValue("at") ?: return@count false
			val date =
				runCatching {
					LocalDate.of(
						at.string("year")?.toInt() ?: return@count false,
						at.string("month")?.toInt() ?: return@count false,
						at.string("day")?.toInt() ?: return@count false,
					)
				}.getOrNull() ?: return@count false
			!date.isBefore(today)
		}
	return OverviewSnapshot(
		profileLabel = profile?.string("label") ?: "Clara user",
		profileId = profile?.string("id").orEmpty(),
		llmHealthy = health?.objectValue("llm")?.bool("ok"),
		model = settings?.string("defaultModel") ?: "No model selected",
		openTodos = open.size,
		dueTodos = due,
		upcomingEvents = upcoming,
	)
}

@Composable
fun OverviewScreen(repository: ClaraRepository) {
	val connection by repository.connection.collectAsState()
	var refresh by remember { mutableIntStateOf(0) }
	var profile by remember { mutableStateOf<JsonObject?>(null) }
	var health by remember { mutableStateOf<JsonObject?>(null) }
	var settings by remember { mutableStateOf<JsonObject?>(null) }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }

	LaunchedEffect(refresh) {
		loading = true
		error = null
		val profileResult = repository.read("profile.get")
		val healthResult = repository.read("health.get")
		val settingsResult = repository.read("settings.get")
		profile = profileResult.getOrNull() as? JsonObject
		health = healthResult.getOrNull() as? JsonObject
		settings = settingsResult.getOrNull() as? JsonObject
		error =
			listOf(profileResult, healthResult, settingsResult)
				.firstOrNull { it.isFailure }
				?.exceptionOrNull()
				?.message
		loading = false
	}

	val snapshot =
		buildOverviewSnapshot(
			profile = profile,
			health = health,
			settings = settings,
			todos = repository.rows("todos"),
			events = repository.rows("events"),
		)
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
			item {
				Text(
					"Some live details are unavailable: $message",
					style = MaterialTheme.typography.bodyMedium,
					color = MaterialTheme.colorScheme.error,
				)
			}
		}
		item {
			OverviewFact(
				icon = Icons.Outlined.Memory,
				label = "Clara's model",
				value =
					when (snapshot.llmHealthy) {
						true -> "Healthy"
						false -> "Offline"
						null -> "Unknown"
					},
				detail = snapshot.model,
			)
		}
		item {
			OverviewFact(
				icon = Icons.Outlined.CheckCircleOutline,
				label = "Todos",
				value = "${snapshot.openTodos} open",
				detail = if (snapshot.dueTodos == 0) "Nothing due now" else "${snapshot.dueTodos} due or overdue",
			)
		}
		item {
			OverviewFact(
				icon = Icons.Outlined.CalendarMonth,
				label = "Calendar",
				value = "${snapshot.upcomingEvents} upcoming",
				detail = "From the calendar on this device",
			)
		}
		item {
			OverviewFact(
				icon = Icons.Outlined.CloudDone,
				label = "Last sync",
				value = if (connection.connected) "Connected" else "Available offline",
				detail = formatSyncTime(connection.lastSyncAt),
			)
		}
		item { androidx.compose.foundation.layout.Spacer(Modifier.padding(bottom = 12.dp)) }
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

private fun formatSyncTime(timestamp: Long): String {
	if (timestamp <= 0) return "Waiting for the first sync"
	return "Synced " +
		DateTimeFormatter.ofPattern("d MMM, HH:mm").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(timestamp))
}
