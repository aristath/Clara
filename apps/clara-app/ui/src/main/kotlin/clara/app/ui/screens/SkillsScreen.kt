package clara.app.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Extension
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.ui.components.QuietCard
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private const val NEW_SKILL_TARGET = "new"
private const val ACTIVE_SKILL_EDITOR_KEY = "skill:active-editor"

@Composable
fun SkillsScreen(repository: ClaraRepository) {
	val actionScope = rememberCoroutineScope()
	val revision by repository.revision.collectAsState()
	var skills by remember { mutableStateOf<List<SkillRecord>>(emptyList()) }
	var query by rememberSaveable { mutableStateOf("") }
	var loading by remember { mutableStateOf(true) }
	var refresh by remember { mutableIntStateOf(0) }
	var error by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }
	var editorTarget by remember(repository) { mutableStateOf("") }
	LaunchedEffect(repository) { editorTarget = repository.loadDraft(ACTIVE_SKILL_EDITOR_KEY).orEmpty() }
	val creating = editorTarget == NEW_SKILL_TARGET
	val editingId = editorTarget.takeIf { it.isNotBlank() && it != NEW_SKILL_TARGET }
	val editing = editingId?.let { id -> skills.firstOrNull { it.id == id } }
	var hasStoredEditorDraft by remember(editingId) { mutableStateOf(false) }
	LaunchedEffect(editingId) { hasStoredEditorDraft = editingId?.let { repository.loadDraft(skillDraftKey(it)) } != null }

	suspend fun openEditor(target: String) {
		repository.replaceDrafts(mapOf(ACTIVE_SKILL_EDITOR_KEY to target)).fold(
			onSuccess = {
				editorTarget = target
				error = null
			},
			onFailure = { error = "Couldn’t open this skill editor because its recovery state could not be saved locally." },
		)
	}

	suspend fun closeEditor(): Result<Unit> =
		repository.replaceDrafts(mapOf(ACTIVE_SKILL_EDITOR_KEY to null)).onSuccess {
			editorTarget = ""
			error = null
		}.onFailure {
			error = "Couldn’t close this skill editor because its recovery state could not be saved locally."
		}

	fun finishEditor(message: String?) {
		editorTarget = ""
		notice = message
		error = null
		refresh += 1
	}

	LaunchedEffect(refresh, revision) {
		loading = true
		error = null
		val result = repository.read("skills.list")
		if (result.isSuccess) skills = parseSkills(result.getOrNull()) else error = result.exceptionOrNull()?.message
		loading = false
	}

	LaunchedEffect(editingId, loading, skills) {
		if (editingId != null && !loading && editing == null && !hasStoredEditorDraft) {
			closeEditor().onSuccess { error = "This skill could not be restored" }
		}
	}

	BackHandler(enabled = editorTarget.isNotBlank()) { actionScope.launch { closeEditor() } }
	if (creating || editing != null || (editingId != null && hasStoredEditorDraft)) {
		SkillEditor(
			repository = repository,
			skillId = editingId,
			skill = editing,
			onBack = { actionScope.launch { closeEditor() } },
			onDiscarded = { finishEditor(null) },
			onQueued = { message -> finishEditor(message) },
			onError = { error = it },
			screenError = error,
		)
		return
	}

	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		item {
			Row(Modifier.fillMaxWidth().padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
				Column(Modifier.weight(1f)) {
					Text("Skills", style = MaterialTheme.typography.headlineSmall)
					Text("Instructions Clara can call on", color = MaterialTheme.colorScheme.onSurfaceVariant)
				}
				IconButton(onClick = { refresh += 1 }, enabled = !loading) { Icon(Icons.Outlined.Refresh, contentDescription = "Refresh skills") }
			}
		}
		item {
			OutlinedTextField(
				query,
				{ query = it },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Search skills") },
				leadingIcon = { Icon(Icons.Outlined.Search, contentDescription = null) },
				singleLine = true,
			)
		}
		item {
			Button(onClick = { actionScope.launch { openEditor(NEW_SKILL_TARGET) } }, modifier = Modifier.fillMaxWidth()) {
				Icon(Icons.Outlined.Add, contentDescription = null)
				Text("New skill")
			}
		}
		error?.let { item { Text(it, color = MaterialTheme.colorScheme.error) } }
		notice?.let { item { Text(it, color = MaterialTheme.colorScheme.primary) } }
		if (loading && skills.isEmpty()) {
			item { Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
		} else {
			val visible = skills.filteredSkills(query)
			if (visible.isEmpty()) {
				item { Text("No matching skills.", color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(vertical = 24.dp)) }
			} else {
				items(visible, key = { it.id }) { skill ->
					QuietCard(onClick = { actionScope.launch { openEditor(skill.id) } }) {
						Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
							Icon(Icons.Outlined.Extension, contentDescription = null, tint = if (skill.disabled) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.primary)
							Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
								Text(skill.name, style = MaterialTheme.typography.titleMedium)
								Text(skill.description.ifBlank { "No description" }, maxLines = 2, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
								Text(skillStatus(skill), style = MaterialTheme.typography.labelSmall, color = if (skill.disabled) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)
							}
						}
					}
				}
			}
		}
		item { Spacer(Modifier.height(12.dp)) }
	}
}

@Composable
private fun SkillEditor(
	repository: ClaraRepository,
	skillId: String?,
	skill: SkillRecord?,
	onBack: () -> Unit,
	onDiscarded: () -> Unit,
	onQueued: (String) -> Unit,
	onError: (String) -> Unit,
	screenError: String?,
) {
	val actionScope = rememberCoroutineScope()
	val focusManager = LocalFocusManager.current
	val keyboardController = LocalSoftwareKeyboardController.current
	val isNew = skillId == null
	val draftKey = skillDraftKey(skillId)
	var id by rememberSaveable(draftKey) { mutableStateOf(skill?.id.orEmpty()) }
	var name by rememberSaveable(draftKey) { mutableStateOf(skill?.name.orEmpty()) }
	var description by rememberSaveable(draftKey) { mutableStateOf(skill?.description.orEmpty()) }
	var content by rememberSaveable(draftKey) { mutableStateOf(skill?.content.orEmpty()) }
	var disabled by rememberSaveable(draftKey) { mutableStateOf(skill?.disabled ?: false) }
	LaunchedEffect(draftKey) {
		parseStoredSkillDraft(repository.loadDraft(draftKey))?.let {
			id = it.id
			name = it.name
			description = it.description
			content = it.content
			disabled = it.disabled
		}
	}
	var validation by remember { mutableStateOf<String?>(null) }
	var actionError by remember { mutableStateOf<String?>(null) }
	var destructiveAction by remember { mutableStateOf<String?>(null) }

	fun persistDraft(next: SkillDraft) {
		clara.app.ui.DurableUiWrites.launch {
			if (repository.replaceDrafts(mapOf(draftKey to storedSkillDraft(next))).isFailure) {
				actionError = "Couldn’t save this skill draft locally. Free storage and try again."
			} else actionError = null
		}
	}
	fun updateDraft(nextId: String = id, nextName: String = name, nextDescription: String = description, nextContent: String = content, nextDisabled: Boolean = disabled) {
		persistDraft(SkillDraft(nextId, nextName, nextDescription, nextContent, nextDisabled))
	}

	Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
		Row(verticalAlignment = Alignment.CenterVertically) {
			IconButton(onClick = { onBack() }) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back to skills") }
			Column {
				Text(if (isNew) "New skill" else skill?.name ?: name.ifBlank { skillId.orEmpty() }, style = MaterialTheme.typography.headlineSmall)
				skill?.let { Text(skillStatus(it), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
			}
		}
		(actionError ?: screenError)?.let { Text(it, color = MaterialTheme.colorScheme.error) }
		if (isNew) OutlinedTextField(id, { id = it; updateDraft(nextId = it) }, modifier = Modifier.fillMaxWidth(), label = { Text("Skill ID") }, supportingText = { Text("Lowercase letters, numbers, dashes, and underscores") }, singleLine = true)
		OutlinedTextField(name, { name = it; updateDraft(nextName = it) }, modifier = Modifier.fillMaxWidth(), label = { Text("Name") }, singleLine = true)
		OutlinedTextField(description, { description = it; updateDraft(nextDescription = it) }, modifier = Modifier.fillMaxWidth(), label = { Text("Description") }, minLines = 2)
		OutlinedTextField(
			content,
			{ content = it; updateDraft(nextContent = it) },
			modifier = Modifier.fillMaxWidth().weight(1f),
			label = { Text("Instructions") },
			textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
		)
		Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
			Column(Modifier.weight(1f)) {
				Text("Disabled", style = MaterialTheme.typography.titleMedium)
				Text("Keep the skill but prevent Clara from using it", color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
			Switch(checked = disabled, onCheckedChange = { disabled = it; updateDraft(nextDisabled = it) })
		}
		validation?.let { Text(it, color = MaterialTheme.colorScheme.error) }
		Button(
			onClick = { actionScope.launch {
				focusManager.clearFocus()
				keyboardController?.hide()
				val draft = SkillDraft(id, name, description, content, disabled)
				validation = draft.validationError(isNew)
				if (validation == null) {
					val payload = if (isNew) draft.payload(true) else buildJsonObject { put("id", skillId); draft.payload(false).forEach { (key, value) -> put(key, value) } }
					val queued =
						repository.mutateWithDraftUpdates(
							if (isNew) "skill.create" else "skill.update",
							payload,
							mapOf(draftKey to null, ACTIVE_SKILL_EDITOR_KEY to null),
						)
					if (queued.isSuccess) {
						onQueued(if (isNew) "Skill creation queued" else "Skill update queued")
					} else {
						val message = "Could not queue skill change"
						actionError = message
						onError(message)
					}
				}
			} },
			modifier = Modifier.fillMaxWidth(),
		) { Text("Save skill") }
		TextButton(
			onClick = { actionScope.launch {
				repository.replaceDrafts(mapOf(draftKey to null, ACTIVE_SKILL_EDITOR_KEY to null)).fold(
					onSuccess = { onDiscarded() },
					onFailure = { actionError = "Couldn’t discard this skill draft locally. Free storage and try again." },
				)
			} },
			modifier = Modifier.align(Alignment.End),
		) { Text("Discard draft") }
		if (!isNew && skill != null) {
			Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				if (skill.hasCore && skill.hasOverlay) {
					OutlinedButton(
						onClick = {
							focusManager.clearFocus()
							keyboardController?.hide()
							actionError = null
							destructiveAction = "reset"
						},
						modifier = Modifier.weight(1f),
					) { Text("Reset built-in") }
				}
				TextButton(
					onClick = {
						focusManager.clearFocus()
						keyboardController?.hide()
						actionError = null
						destructiveAction = "delete"
					},
					modifier = Modifier.weight(1f),
				) {
					Text(if (skill.hasCore) "Disable built-in" else "Delete skill", color = MaterialTheme.colorScheme.error)
				}
			}
		}
	}

	destructiveAction?.let { action ->
		val reset = action == "reset"
		AlertDialog(
			onDismissRequest = { destructiveAction = null },
			title = { Text(if (reset) "Reset ${skill?.name}?" else if (skill?.hasCore == true) "Disable ${skill.name}?" else "Delete ${skill?.name}?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text(if (reset) "Your custom version will be removed and Clara's built-in instructions restored." else if (skill?.hasCore == true) "The built-in skill remains available to re-enable later." else "This custom skill will be permanently removed from Clara.")
					actionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(onClick = { actionScope.launch {
					val op = if (reset) "skill.reset" else "skill.delete"
					val queued =
						repository.mutateWithDraftUpdates(
							op,
							buildJsonObject { put("id", skill!!.id) },
							mapOf(draftKey to null, ACTIVE_SKILL_EDITOR_KEY to null),
						)
					if (queued.isSuccess) {
						onQueued(if (reset) "Built-in skill restored" else "Skill change queued")
					} else {
						val message = "Could not queue skill change"
						actionError = message
						onError(message)
					}
				} }) { Text(if (reset) "Reset" else if (skill?.hasCore == true) "Disable" else "Delete", color = if (reset) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { actionError = null; destructiveAction = null }) { Text("Cancel") } },
		)
	}
}

private fun skillStatus(skill: SkillRecord): String =
	listOf(if (skill.disabled) "Disabled" else "Enabled", if (skill.hasOverlay) "Customized" else "Built in").joinToString(" · ")

private fun storedSkillDraft(draft: SkillDraft): String =
	buildJsonObject {
		put("id", draft.id); put("name", draft.name); put("description", draft.description); put("content", draft.content); put("disabled", draft.disabled)
	}.toString()

private fun parseStoredSkillDraft(value: String?): SkillDraft? =
	runCatching {
		if (value == null) return null
		val objectValue = Json.parseToJsonElement(value) as JsonObject
		SkillDraft(
			id = (objectValue["id"] as? JsonPrimitive)?.content.orEmpty(),
			name = (objectValue["name"] as? JsonPrimitive)?.content.orEmpty(),
			description = (objectValue["description"] as? JsonPrimitive)?.content.orEmpty(),
			content = (objectValue["content"] as? JsonPrimitive)?.content.orEmpty(),
			disabled = (objectValue["disabled"] as? JsonPrimitive)?.content?.toBooleanStrictOrNull() ?: false,
		)
	}.getOrNull()

private fun skillDraftKey(id: String?): String = "skill:${id ?: NEW_SKILL_TARGET}"
