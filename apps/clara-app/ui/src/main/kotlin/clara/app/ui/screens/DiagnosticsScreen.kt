package clara.app.ui.screens

import android.content.Intent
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
import androidx.compose.material.icons.outlined.SyncProblem
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.system.data.FailedChange
import clara.app.system.service.ConnectionSnapshot
import clara.app.ui.BuildConfig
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
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class DiagnosticsSnapshot(
	val coreVersion: String,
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
		coreVersion = value.objectValue("core")?.string("version") ?: "Unknown",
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
				detail = activityDetail(envelope.string("type").orEmpty(), event),
			)
		}
		.orEmpty()
		.sortedByDescending { it.seq }

private fun activityDetail(type: String, event: JsonObject?): String {
	if (type.startsWith("capability.discovery.")) {
		val target = event?.string("tool", "parent")
		val operation = event?.string("name") ?: "Capability discovery"
		if (!target.isNullOrBlank()) return "$operation · $target"
	}
	return listOfNotNull(
		event?.string("status"),
		event?.string("label", "detail", "message", "error", "name"),
	).joinToString(" · ").ifBlank { "No additional detail" }
}

@Composable
fun DiagnosticsScreen(
	repository: ClaraRepository,
	appVersion: String = BuildConfig.VERSION_NAME,
	onShareReport: ((String) -> Unit)? = null,
) {
	val context = LocalContext.current
	val actionScope = rememberCoroutineScope()
	val connection by repository.connection.collectAsState()
	var refresh by remember { mutableIntStateOf(0) }
	var loading by remember { mutableStateOf(true) }
	var diagnostics by remember { mutableStateOf<DiagnosticsSnapshot?>(null) }
	var activity by remember { mutableStateOf<List<ActivityRow>>(emptyList()) }
	var failedChanges by remember { mutableStateOf<List<FailedChange>>(emptyList()) }
	var discard by remember { mutableStateOf<FailedChange?>(null) }
	var conflictReview by remember { mutableStateOf<FailedChange?>(null) }
	var error by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }
	val shareReport =
		onShareReport ?: { report: String ->
			context.startActivity(
				Intent.createChooser(
					Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, report),
					"Share Clara diagnostics",
				),
			)
		}

	LaunchedEffect(refresh) {
		loading = true
		error = null
		val diagnosticsResult = repository.read("diagnostics.get")
		val activityResult = repository.read("activity.list", buildJsonObject { put("limit", 100) })
		diagnostics = parseDiagnostics(diagnosticsResult.getOrNull() as? JsonObject)
		activity = parseActivity(activityResult.getOrNull() as? JsonObject)
		failedChanges = repository.failedChanges()
		error = listOf(diagnosticsResult, activityResult).firstOrNull { it.isFailure }?.exceptionOrNull()?.message
		loading = false
	}

	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp),
		verticalArrangement = Arrangement.spacedBy(4.dp),
	) {
		item {
			Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
				Text("Runtime", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
				TextButton(onClick = { refresh += 1 }, enabled = !loading) { Text(if (loading) "Reading…" else "Refresh") }
			}
		}
		error?.let { item { Text("Live diagnostics are unavailable: $it", color = MaterialTheme.colorScheme.error) } }
		notice?.let { item { Text(it, color = MaterialTheme.colorScheme.primary) } }
		if (failedChanges.isNotEmpty()) {
			item {
				Column(Modifier.padding(top = 6.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
					Text("Changes that need you", style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.error)
					Text(
						if (failedChanges.size == 1) {
							"Clara couldn't apply this change. Retry it, or discard it if you no longer want it."
						} else {
							"Clara couldn't apply these ${failedChanges.size} changes. Retry them, or discard any you no longer want."
						},
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
			}
			items(failedChanges, key = { it.idemKey }) { change ->
				FailedChangeCard(
					change = change,
					onRetry = {
						actionScope.launch {
						val result = repository.retryFailedChange(change.idemKey)
						if (result.isSuccess) {
							failedChanges = failedChanges.filterNot { it.idemKey == change.idemKey }
							notice = "${failedOperationLabel(change.operation)} queued to retry"
						} else {
							notice = "That change is no longer waiting for recovery"
							failedChanges = repository.failedChanges()
						}
						}
					},
					onDiscard = { discard = change },
					onReviewConflict = { conflictReview = change },
				)
			}
		}
		diagnostics?.let { snapshot ->
			item {
				QuietCard {
					Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
						Text("Versions", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
						Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
							Column(Modifier.weight(1f)) {
								Text("Android app", style = MaterialTheme.typography.bodyMedium)
								Text(appVersion, style = MaterialTheme.typography.titleMedium)
							}
							Column(Modifier.weight(1f)) {
								Text("Clara Core", style = MaterialTheme.typography.bodyMedium)
								Text(snapshot.coreVersion, style = MaterialTheme.typography.titleMedium)
							}
						}
						Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
							OutlinedButton(onClick = { shareReport(buildDiagnosticReport(appVersion, connection, snapshot)) }) {
								Text("Share redacted report")
							}
						}
					}
				}
			}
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
						Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
							Button(
								onClick = {
									actionScope.launch { notice =
										if (repository.mutate("chatEmbeddings.index", buildJsonObject { put("limit", 1000) }).isSuccess) {
											"Chat indexing queued"
										} else {
											"Could not queue chat indexing"
										} }
								},
							) { Text("Index missing chat memory") }
						}
					}
				}
			}
		}
		item { Text("Recent activity", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 8.dp)) }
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

	discard?.let { change ->
		val label = failedOperationLabel(change.operation)
		AlertDialog(
			onDismissRequest = { discard = null },
			title = { Text("Discard $label?") },
			text = {
				Text(failedChangeDiscardMessage(change.operation))
			},
			confirmButton = {
				TextButton(
					onClick = { actionScope.launch {
						val result = repository.discardFailedChange(change.idemKey)
						failedChanges = repository.failedChanges()
						notice = if (result.isSuccess) "$label discarded" else "That change was already resolved"
						discard = null
					} },
					modifier = Modifier.semantics { contentDescription = "Confirm discard $label" },
				) { Text("Discard", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { discard = null }) { Text("Keep change") } },
		)
	}

	conflictReview?.let { change ->
		val label = failedOperationLabel(change.operation)
		AlertDialog(
			onDismissRequest = { conflictReview = null },
			title = { Text("Resolve $label conflict") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("This item changed in Clara after the phone's copy was read. Your phone version is still preserved locally.")
					if (change.fields.isNotEmpty()) {
						Text("Both versions changed: ${change.fields.joinToString { conflictFieldLabel(it) }}")
					}
					if (change.operation.endsWith(".update")) {
						Text("To amend the phone version, close this dialog, edit the item normally, and save it again.")
					}
					Text("Keep phone version applies it over Clara's current values. Use Clara version deliberately discards the unapplied phone change.")
				}
			},
			confirmButton = {
				Button(
					onClick = { actionScope.launch {
						val result = repository.keepFailedConflict(change.idemKey)
						if (result.isSuccess) {
							failedChanges = repository.failedChanges()
							notice = "$label queued with the phone version"
							conflictReview = null
						} else {
							notice = "Sync Clara's latest data, then review this conflict again"
						}
					} },
				) { Text("Keep phone") }
			},
			dismissButton = {
				Row {
					TextButton(
						onClick = { actionScope.launch {
							val result = repository.discardFailedChange(change.idemKey)
							failedChanges = repository.failedChanges()
							notice = if (result.isSuccess) "$label resolved with Clara's version" else "That conflict was already resolved"
							conflictReview = null
						} },
					) { Text("Use Clara", color = MaterialTheme.colorScheme.error) }
					TextButton(onClick = { conflictReview = null }) { Text("Not now") }
				}
			},
		)
	}
}

internal fun buildDiagnosticReport(
	appVersion: String,
	connection: ConnectionSnapshot,
	snapshot: DiagnosticsSnapshot,
): String =
	buildString {
		appendLine("Clara diagnostic report")
		appendLine("Generated: ${Instant.now()}")
		appendLine("Android app: $appVersion")
		appendLine("Clara Core: ${snapshot.coreVersion}")
		appendLine("Connection: ${if (connection.connected) "connected" else "offline"}")
		appendLine("Route: ${diagnosticRoute(connection.route)}")
		appendLine("Last sync: ${connection.lastSyncAt.takeIf { it > 0 }?.let(Instant::ofEpochMilli) ?: "never"}")
		appendLine("Core uptime: ${formatDuration(snapshot.uptimeSeconds)}")
		appendLine("LLM: ${if (snapshot.llmHealthy) "healthy" else "offline"} (${snapshot.model})")
		appendLine("Tool servers: ${snapshot.mcpConnected}/${snapshot.mcpConfigured} connected")
		appendLine("Chat memory: ${snapshot.embeddingCoverage}% indexed (${snapshot.embeddings}/${snapshot.messages})")
		appendLine("Disk: ${snapshot.diskCapacity} used, ${snapshot.diskAvailable} free")
		append("This report excludes pairing secrets, keys, addresses, paths, messages, and activity details.")
	}

private fun diagnosticRoute(route: String?): String =
	when (route?.uppercase()) {
		"CLOUDFLARE" -> "Cloudflare tunnel"
		else -> "unavailable"
	}

@Composable
private fun FailedChangeCard(
	change: FailedChange,
	onRetry: () -> Unit,
	onDiscard: () -> Unit,
	onReviewConflict: () -> Unit,
) {
	val label = failedOperationLabel(change.operation)
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
			Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Top) {
				Icon(Icons.Outlined.SyncProblem, contentDescription = null, tint = MaterialTheme.colorScheme.error)
				Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
					Text(label, style = MaterialTheme.typography.titleMedium)
					Text(
						if (change.attempts == 1) "Clara tried once" else "Clara tried ${change.attempts} times",
						style = MaterialTheme.typography.labelSmall,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					Text(failedChangeReason(change.error), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
				}
			}
			Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				OutlinedButton(onClick = onDiscard, modifier = Modifier.weight(1f)) { Text("Discard") }
				Button(
					onClick = if (change.isEntityConflict()) onReviewConflict else onRetry,
					modifier = Modifier.weight(1f),
				) { Text(if (change.isEntityConflict()) "Review conflict" else "Retry") }
			}
		}
	}
}

internal fun failedOperationLabel(operation: String): String =
	when (operation) {
		"chat.send" -> "Send message"
		"chat.steer" -> "Steer chat"
		"chat.stop" -> "Stop chat"
		"chatEmbeddings.index" -> "Index chat memory"
		"message.react" -> "React to message"
		"message.reaction.clear" -> "Remove message reaction"
		"device.revoke" -> "Revoke device"
		"device.revokeAll" -> "Revoke every device"
		"event.create" -> "Create event"
		"event.update" -> "Update event"
		"event.delete" -> "Delete event"
		"phone.calendar.demote" -> "Change calendar ownership"
		"phone.calendar.detach" -> "Remove Android calendar copy"
		"file.write" -> "Save file"
		"file.rename" -> "Rename file"
		"file.delete" -> "Delete file"
		"identity.update" -> "Update identity"
		"memory.delete" -> "Delete memory"
		"memory.reinforce" -> "Reinforce memory"
		"profile.update" -> "Update profile"
		"session.agent" -> "Change chat agent"
		"session.archive" -> "Archive chat"
		"session.compact" -> "Compact chat"
		"session.create" -> "Create chat"
		"session.clear" -> "Clear chat"
		"session.delete" -> "Delete chat"
		"session.rename" -> "Rename chat"
		"session.replace" -> "Replace chat history"
		"settings.update" -> "Save settings"
		"todo.create" -> "Create todo"
		"todo.update" -> "Update todo"
		"todo.delete" -> "Delete todo"
		else -> operation.replace('.', ' ').replaceFirstChar { it.uppercase() }
	}

internal fun failedChangeReason(error: String): String =
	when (error) {
		"todo_conflict", "event_conflict" -> "This item also changed in Clara. Review the conflict before choosing which version to keep."
		else -> error.trim().replace(Regex("\\s+"), " ").take(240).ifBlank { "Clara rejected this change" }
	}

internal fun FailedChange.isEntityConflict(): Boolean =
	(operation.startsWith("todo.") && error == "todo_conflict") ||
		(operation.startsWith("event.") && error == "event_conflict")

internal fun conflictFieldLabel(field: String): String =
	when (field) {
		"allDay" -> "all-day setting"
		"dependencyIds" -> "dependencies"
		"dueAt" -> "due date"
		"sortOrder" -> "order"
		else -> field.replaceFirstChar { it.uppercase() }.lowercase()
	}

internal fun failedChangeDiscardMessage(operation: String): String =
	if (operation == "session.replace") {
		"This removes the unapplied history change and its dependent edited resend. Clara's current data will stay as it is."
	} else {
		"This removes the unapplied phone change. Clara's current data will stay as it is."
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
