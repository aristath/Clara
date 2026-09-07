package clara.app.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Save
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.ui.components.QuietCard
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val MCP_SERVER_DRAFT_KEY = "settings:mcp-server"

@Composable
fun McpSettingsPanel(
	repository: ClaraRepository,
	servers: List<McpServerSettings>,
	onServersChanged: (List<McpServerSettings>) -> Unit,
	onNotice: (String) -> Unit,
) {
	val actionScope = rememberCoroutineScope()
	var editorDraft by remember(repository) { mutableStateOf<McpServerDraft?>(null) }
	LaunchedEffect(repository) { editorDraft = parseStoredMcpServerDraft(repository.loadSensitiveDraft(MCP_SERVER_DRAFT_KEY)) }
	var editorError by remember { mutableStateOf<String?>(null) }

	fun updateEditor(value: McpServerDraft): Boolean {
		editorDraft = value
		clara.app.ui.DurableUiWrites.launch {
			if (repository.replaceSensitiveDrafts(mapOf(MCP_SERVER_DRAFT_KEY to storedMcpServerDraft(value))).isFailure) {
				editorError = "Couldn’t save this server draft securely on the phone. Free storage and try again."
			} else {
				editorError = null
			}
		}
		return true
	}

	suspend fun openEditor(initial: McpServerDraft) {
		val stored = parseStoredMcpServerDraft(repository.loadSensitiveDraft(MCP_SERVER_DRAFT_KEY))
		val next = stored?.takeIf { it.originalName == initial.originalName } ?: initial
		if (repository.replaceSensitiveDrafts(mapOf(MCP_SERVER_DRAFT_KEY to storedMcpServerDraft(next))).isFailure) {
			editorError = "Couldn’t open this server safely because its recovery draft could not be saved."
			return
		}
		editorDraft = next
		editorError = null
	}

	suspend fun closeEditor(discard: Boolean = false) {
		if (discard && repository.replaceSensitiveDrafts(mapOf(MCP_SERVER_DRAFT_KEY to null)).isFailure) {
			editorError = "Couldn’t discard this server draft securely on the phone. Free storage and try again."
			return
		}
		editorDraft = null
		editorError = null
	}

	BackHandler(enabled = editorDraft != null) { actionScope.launch { closeEditor() } }
	if (editorDraft != null) {
		McpServerEditor(
			draft = editorDraft!!,
			actionError = editorError,
			onDraftChange = { updateEditor(it) },
			onBack = { actionScope.launch { closeEditor() } },
			onDiscard = { actionScope.launch { closeEditor(discard = true) } },
			onSave = { draft ->
				actionScope.launch {
				val result =
					repository.mutateWithSensitiveDraftUpdates(
						"settings.update",
						draft.upsertPayload(),
						mapOf(MCP_SERVER_DRAFT_KEY to null),
					)
				if (result.isSuccess) {
					onServersChanged(servers.withQueuedUpsert(draft))
					onNotice(if (draft.originalName == null) "Server creation queued for Clara" else "Server update queued for Clara")
					closeEditor()
				} else editorError = "Could not queue server change"
				}
			},
			onDelete = { draft ->
				actionScope.launch {
				val result =
					repository.mutateWithSensitiveDraftUpdates(
						"settings.update",
						draft.deletePayload(),
						mapOf(MCP_SERVER_DRAFT_KEY to null),
					)
				if (result.isSuccess) {
					onServersChanged(servers.withoutServer(draft.originalName ?: draft.name))
					onNotice("Server deletion queued for Clara")
					closeEditor()
				} else editorError = "Could not queue server deletion"
				}
			},
		)
		return
	}

	Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
		Text("Tool servers", style = MaterialTheme.typography.titleLarge)
		Text(
			"Connections that add tools to Clara. Credentials stay on the box and are never shown on this phone.",
			style = MaterialTheme.typography.bodySmall,
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
		editorError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
		Button(onClick = { actionScope.launch { openEditor(McpServerDraft()) } }, modifier = Modifier.fillMaxWidth()) {
			Icon(Icons.Outlined.Add, contentDescription = null)
			Text("Add server")
		}
		if (servers.isEmpty()) {
			Text("No tool servers configured.", color = MaterialTheme.colorScheme.onSurfaceVariant)
		} else {
			servers.forEach { server ->
				QuietCard(onClick = { actionScope.launch { openEditor(server.toDraft()) } }) {
					Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
						Text(server.title, style = MaterialTheme.typography.titleMedium)
						if (server.description.isNotBlank()) {
							Text(server.description, style = MaterialTheme.typography.bodySmall)
						}
						Text(
							"${server.name} · ${server.transport} · ${server.endpoint}",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
						if (server.configuredSecrets > 0) {
							Text("${server.configuredSecrets} protected value${if (server.configuredSecrets == 1) "" else "s"}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
						}
					}
				}
			}
		}
	}
}

@Composable
private fun McpServerEditor(
	draft: McpServerDraft,
	actionError: String?,
	onDraftChange: (McpServerDraft) -> Unit,
	onBack: () -> Unit,
	onDiscard: () -> Unit,
	onSave: (McpServerDraft) -> Unit,
	onDelete: (McpServerDraft) -> Unit,
) {
	val focusManager = LocalFocusManager.current
	val keyboardController = LocalSoftwareKeyboardController.current
	var validation by remember { mutableStateOf<String?>(null) }
	var confirmDelete by remember { mutableStateOf(false) }
	val variables = if (draft.transport == "stdio") draft.env else draft.headers
	fun updateDraft(value: McpServerDraft) {
		validation = null
		onDraftChange(value)
	}
	fun updateVariables(next: List<McpVariableDraft>) {
		updateDraft(if (draft.transport == "stdio") draft.copy(env = next) else draft.copy(headers = next))
	}

	Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
		Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
			Column {
				Text(draft.originalName ?: "New tool server", style = MaterialTheme.typography.titleLarge)
				Text("Credentials are write-only", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
			TextButton(onClick = onBack) { Text("Back") }
		}
		SettingTextField("Server name", draft.name) { updateDraft(draft.copy(name = it)) }
		SettingTextField("Title", draft.title) { updateDraft(draft.copy(title = it)) }
		OutlinedTextField(
			draft.description,
			{ updateDraft(draft.copy(description = it)) },
			modifier = Modifier.fillMaxWidth(),
			label = { Text("Description") },
			supportingText = { Text("${draft.description.trim().length}/$MCP_SERVER_DESCRIPTION_MAX_LENGTH") },
			isError = draft.description.trim().length > MCP_SERVER_DESCRIPTION_MAX_LENGTH,
			minLines = 2,
		)
		Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
			listOf("http" to "HTTP", "http-adapter" to "Adapter", "stdio" to "Local").forEach { (value, label) ->
				FilterChip(selected = draft.transport == value, onClick = { updateDraft(draft.copy(transport = value)) }, label = { Text(label) })
			}
		}
		SettingTextField(if (draft.transport == "stdio") "Command" else "Server URL", draft.endpoint) {
			updateDraft(draft.copy(endpoint = it))
		}
		if (draft.transport == "stdio") {
			OutlinedTextField(
				draft.args,
				{ updateDraft(draft.copy(args = it)) },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Arguments") },
				supportingText = { Text("One argument per line") },
				minLines = 3,
			)
		}
		Text(if (draft.transport == "stdio") "Environment" else "Headers", style = MaterialTheme.typography.titleMedium)
		variables.forEachIndexed { index, variable ->
			VariableEditor(variable, index) { changed ->
				updateVariables(variables.toMutableList().apply { this[index] = changed })
			}
		}
		TextButton(onClick = { updateVariables(variables + McpVariableDraft()) }) {
			Icon(Icons.Outlined.Add, contentDescription = null)
			Text(if (draft.transport == "stdio") "Add environment value" else "Add header")
		}
		(validation ?: actionError)?.let { Text(it, color = MaterialTheme.colorScheme.error) }
		Button(
			onClick = {
				focusManager.clearFocus()
				keyboardController?.hide()
				validation = draft.validationError()
				if (validation == null) onSave(draft)
			},
			modifier = Modifier.fillMaxWidth(),
		) {
			Icon(Icons.Outlined.Save, contentDescription = null)
			Text("Save server")
		}
		TextButton(onClick = onDiscard, modifier = Modifier.fillMaxWidth()) { Text("Discard draft") }
		if (draft.originalName != null) {
			TextButton(onClick = { focusManager.clearFocus(); keyboardController?.hide(); confirmDelete = true }, modifier = Modifier.fillMaxWidth()) {
				Icon(Icons.Outlined.Delete, contentDescription = null)
				Text("Delete server", color = MaterialTheme.colorScheme.error)
			}
		}
	}
	if (confirmDelete) {
		AlertDialog(
			onDismissRequest = { confirmDelete = false },
			title = { Text("Delete ${draft.originalName}?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("Clara will lose every tool supplied by this server until it is configured again.")
					actionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = { TextButton(onClick = { onDelete(draft) }) { Text("Delete", color = MaterialTheme.colorScheme.error) } },
			dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
		)
	}
}

@Composable
private fun VariableEditor(variable: McpVariableDraft, index: Int, onChange: (McpVariableDraft) -> Unit) {
	if (variable.removed) {
		Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
			Text("${variable.originalKey ?: variable.key.ifBlank { "New value" }} will be removed", color = MaterialTheme.colorScheme.error)
			TextButton(onClick = { onChange(variable.copy(removed = false)) }) { Text("Undo") }
		}
		return
	}
	SettingTextField("Variable name ${index + 1}", variable.key, enabled = !variable.configured) {
		onChange(variable.copy(key = it))
	}
	OutlinedTextField(
		variable.value,
		{ onChange(variable.copy(value = it)) },
		modifier = Modifier.fillMaxWidth().testTag("mcp-value:${variable.key}"),
		label = { Text(if (variable.configured) "Replacement value" else "Value") },
		placeholder = { if (variable.configured) Text("Configured — leave blank to keep") },
		visualTransformation = if (variable.configured || looksSecret(variable.key)) PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
		singleLine = true,
	)
	TextButton(onClick = { onChange(variable.copy(removed = true)) }) { Text("Remove ${variable.key.ifBlank { "value" }}") }
}

private fun looksSecret(key: String): Boolean = Regex("(?i).*(api.?key|token|secret|password|authorization|cookie).*").matches(key)
