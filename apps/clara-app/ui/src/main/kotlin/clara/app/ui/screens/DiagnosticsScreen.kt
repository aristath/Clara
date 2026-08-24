package clara.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.Button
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
import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.int
import clara.app.ui.model.long
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class DiagnosticsSnapshot(
	val llmHealthy: Boolean,
	val model: String,
	val uptimeSeconds: Long,
	val mcpConnected: Int,
	val mcpConfigured: Int,
	val diskCapacity: String,
	val diskAvailable: String,
	val diskMount: String,
	val embeddings: Int,
	val messages: Int,
	val embeddingCoverage: Int,
)

data class ActivityRow(
	val seq: Long,
	val timestamp: String,
	val type: String,
	val scope: String,
	val detail: String,
)

fun parseDiagnostics(value: JsonObject?): DiagnosticsSnapshot? {
	value ?: return null
	val mcp = value.objectValue("mcp")
	val disk = value.objectValue("disk")
	val embeddings = value.objectValue("memory")?.objectValue("chatEmbeddings")
	return DiagnosticsSnapshot(
		llmHealthy = value.objectValue("llm")?.bool("ok") ?: false,
		model = value.objectValue("settings")?.string("defaultModel") ?: "No model",
		uptimeSeconds = value.long("uptimeSeconds") ?: 0,
		mcpConnected = mcp?.arrayValue("connected")?.size ?: 0,
		mcpConfigured = mcp?.int("configured") ?: 0,
		diskCapacity = disk?.string("capacity") ?: "—",
		diskAvailable = disk?.string("available") ?: "—",
		diskMount = disk?.string("mount") ?: "—",
		embeddings = embeddings?.int("embeddings") ?: 0,
		messages = embeddings?.int("messages") ?: 0,
		embeddingCoverage = embeddings?.int("coverage") ?: 0,
	)
}

fun parseActivity(value: JsonObject?): List<ActivityRow> =
	value
		?.arrayValue("events")
		?.mapNotNull { element ->
			val envelope = element as? JsonObject ?: return@mapNotNull null
			val event = envelope.objectValue("event")
			ActivityRow(
				seq = envelope.long("seq") ?: return@mapNotNull null,
				timestamp = envelope.string("ts").orEmpty(),
				type = envelope.string("type") ?: "activity",
				scope = event?.string("scope") ?: "system",
				detail =
					listOfNotNull(
						event?.string("status"),
						event?.string("label", "detail", "message", "error"),
					).joinToString(" · ").ifBlank { "No additional detail" },
			)
		}
		.orEmpty()
		.sortedByDescending { it.seq }

@Composable
fun DiagnosticsScreen(repository: ClaraRepository) {
	val connection by repository.connection.collectAsState()
	var refresh by remember { mutableIntStateOf(0) }
	var loading by remember { mutableStateOf(true) }
	var diagnostics by remember { mutableStateOf<DiagnosticsSnapshot?>(null) }
	var activity by remember { mutableStateOf<List<ActivityRow>>(emptyList()) }
	var error by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }

	LaunchedEffect(refresh) {
		loading = true
		error = null
		val diagnosticsResult = repository.read("diagnostics.get")
		val activityResult = repository.read("activity.list", buildJsonObject { put("limit", 100) })
		diagnostics = parseDiagnostics(diagnosticsResult.getOrNull() as? JsonObject)
		activity = parseActivity(activityResult.getOrNull() as? JsonObject)
		error = listOf(diagnosticsResult, activityResult).firstOrNull { it.isFailure }?.exceptionOrNull()?.message
		loading = false
	}

	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		item {
			Row(Modifier.fillMaxWidth().padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
				Column(Modifier.weight(1f)) {
					Text("Clara's runtime", style = MaterialTheme.typography.headlineSmall)
					Text(
						if (connection.connected) "Live over ${connection.route ?: "a verified route"}" else "Showing the most recent available state",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
				TextButton(onClick = { refresh += 1 }, enabled = !loading) { Text(if (loading) "Reading…" else "Refresh") }
			}
		}
		error?.let { item { Text("Live diagnostics are unavailable: $it", color = MaterialTheme.colorScheme.error) } }
		notice?.let { item { Text(it, color = MaterialTheme.colorScheme.primary) } }
		diagnostics?.let { snapshot ->
			item {
				DiagnosticFact(Icons.Outlined.Cloud, "LLM", if (snapshot.llmHealthy) "Healthy" else "Offline", snapshot.model)
			}
			item {
				DiagnosticFact(
					Icons.Outlined.Hub,
					"Tool servers",
					"${snapshot.mcpConnected}/${snapshot.mcpConfigured} connected",
					"Core uptime ${formatDuration(snapshot.uptimeSeconds)}",
				)
			}
			item {
				DiagnosticFact(
					Icons.Outlined.Storage,
					"Disk",
					snapshot.diskCapacity,
					"${snapshot.diskAvailable} free on ${snapshot.diskMount}",
				)
			}
			item {
				QuietCard {
					Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
						Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
							Icon(Icons.Outlined.Memory, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
							Column(Modifier.weight(1f)) {
								Text("Chat memory", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
								Text("${snapshot.embeddingCoverage}% indexed", style = MaterialTheme.typography.titleMedium)
								Text("${snapshot.embeddings}/${snapshot.messages} messages", color = MaterialTheme.colorScheme.onSurfaceVariant)
							}
						}
						Button(
							onClick = {
								notice =
									if (repository.mutate("chatEmbeddings.index", buildJsonObject { put("limit", 1000) }).isSuccess) {
										"Chat indexing queued"
									} else {
										"Could not queue chat indexing"
									}
							},
							modifier = Modifier.fillMaxWidth(),
						) { Text("Index missing chat memory") }
					}
				}
			}
		}
		item { Text("Recent activity", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(top = 8.dp)) }
		if (activity.isEmpty()) {
			item { Text("No recent activity is available.", color = MaterialTheme.colorScheme.onSurfaceVariant) }
		} else {
			items(activity.take(30), key = { it.seq }) { event ->
				QuietCard {
					Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
						Row {
							Text(event.type, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
							Text(event.scope, style = MaterialTheme.typography.labelSmall)
						}
						Text(event.detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
						Text(formatActivityTime(event.timestamp), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
					}
				}
			}
		}
		item { androidx.compose.foundation.layout.Spacer(Modifier.padding(bottom = 12.dp)) }
	}
}

@Composable
private fun DiagnosticFact(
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

private fun formatDuration(seconds: Long): String {
	val days = seconds / 86_400
	val hours = seconds % 86_400 / 3_600
	val minutes = seconds % 3_600 / 60
	return listOfNotNull(if (days > 0) "${days}d" else null, if (hours > 0) "${hours}h" else null, "${minutes}m").joinToString(" ")
}

private fun formatActivityTime(value: String): String =
	runCatching {
		DateTimeFormatter.ofPattern("d MMM, HH:mm:ss").withZone(ZoneId.systemDefault()).format(Instant.parse(value))
	}.getOrDefault(value)
