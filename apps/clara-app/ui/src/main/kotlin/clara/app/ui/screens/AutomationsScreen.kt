package clara.app.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuAnchorType
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Switch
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.automation.AutomationActionKind
import clara.app.system.automation.AutomationAuthority
import clara.app.system.automation.AutomationChange
import clara.app.system.automation.AutomationChangePhase
import clara.app.system.automation.AutomationRepository
import clara.app.system.automation.AutomationRule
import clara.app.system.automation.AutomationRuleState
import clara.app.system.automation.AutomationRun
import clara.app.system.automation.AutomationRunState
import clara.app.system.automation.AutomationRunStatus
import clara.app.system.automation.AutomationScope
import clara.app.system.automation.AutomationSnapshot
import clara.app.system.automation.AutomationTriggerKind
import clara.app.system.data.ClaraRepository
import clara.app.ui.components.QuietTab
import clara.app.ui.design.LocalCatppuccinColors
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private enum class AutomationPane { RULES, ACTIVITY }

@Composable
fun AutomationsScreen(repository: ClaraRepository) {
	val actionScope = rememberCoroutineScope()
	val automations = remember(repository) { AutomationRepository(repository) }
	val snapshotFlow = remember(automations) { automations.observeSnapshot() }
	val snapshot by snapshotFlow.collectAsState(initial = AutomationSnapshot(emptyList(), emptyList(), emptyList()))
	var pane by rememberSaveable { mutableStateOf(AutomationPane.RULES) }
	var archivedExpanded by rememberSaveable { mutableStateOf(false) }
	var editor by remember(repository) { mutableStateOf<AutomationEditorState?>(null) }
	LaunchedEffect(repository) { editor = decodeAutomationEditor(repository.loadDraft(AUTOMATION_EDITOR_DRAFT)) }
	var notice by rememberSaveable { mutableStateOf<String?>(null) }

	fun updateEditor(value: AutomationEditorState): Boolean {
		editor = value
		notice = null
		clara.app.ui.DurableUiWrites.launch {
			if (repository.replaceDrafts(mapOf(AUTOMATION_EDITOR_DRAFT to value.encode())).isFailure) {
				notice = "Couldn’t save this automation draft locally. Free storage and try again."
			} else if (notice?.startsWith("Couldn’t save this automation draft") == true) notice = null
		}
		return true
	}
	suspend fun openEditor(initial: AutomationEditorState) {
		val stored = decodeAutomationEditor(repository.loadDraft(AUTOMATION_EDITOR_DRAFT))
		val next = stored?.takeIf { it.id == initial.id } ?: initial
		if (repository.replaceDrafts(mapOf(AUTOMATION_EDITOR_DRAFT to next.encode())).isFailure) {
			notice = "Couldn’t open this automation safely because its recovery draft could not be saved."
			return
		}
		editor = next
		notice = null
	}
	suspend fun closeEditor(discard: Boolean = false) {
		if (discard && repository.replaceDrafts(mapOf(AUTOMATION_EDITOR_DRAFT to null)).isFailure) {
			notice = "Couldn’t discard this automation draft locally. Free storage and try again."
			return
		}
		editor = null
		notice = null
	}
	BackHandler(enabled = editor != null) { actionScope.launch { closeEditor() } }

	if (editor != null) {
		AutomationRuleEditor(
			state = editor!!,
			onChange = { updateEditor(it) },
			onClose = { actionScope.launch { closeEditor() } },
			onDiscard = { actionScope.launch { closeEditor(discard = true) } },
			onSave = { state ->
				actionScope.launch {
				val draft = state.toRuleDraft()
				if (draft.isFailure) {
					notice = draft.exceptionOrNull()?.message ?: "Check this rule"
					return@launch
				}
				val result =
					if (state.id == null) {
						automations.create(draft.getOrThrow(), mapOf(AUTOMATION_EDITOR_DRAFT to null)).map { Unit }
					} else {
						val current = snapshot.rules.firstOrNull { it.rule.id == state.id }?.rule
						when {
							current == null -> Result.failure(IllegalStateException("This rule no longer exists"))
							current.revision != state.revision -> Result.failure(IllegalStateException("This rule changed. Close and reopen it before saving."))
							else -> automations.update(current, draft.getOrThrow(), mapOf(AUTOMATION_EDITOR_DRAFT to null))
						}
					}
				if (result.isSuccess) closeEditor() else notice = result.exceptionOrNull()?.message ?: "Unable to save this rule"
				}
			},
			onArchive = { state ->
				actionScope.launch {
				val current = snapshot.rules.firstOrNull { it.rule.id == state.id }?.rule ?: return@launch
				val result =
					if (current.archived) {
						automations.restore(current, mapOf(AUTOMATION_EDITOR_DRAFT to null))
					} else {
						automations.archive(current, mapOf(AUTOMATION_EDITOR_DRAFT to null))
					}
				if (result.isSuccess) closeEditor() else notice = result.exceptionOrNull()?.message
				}
			},
			notice = notice,
		)
		return
	}

	Box(Modifier.fillMaxSize()) {
		Column(Modifier.fillMaxSize()) {
			Row(
				Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp),
				horizontalArrangement = Arrangement.spacedBy(4.dp),
			) {
				QuietTab(pane == AutomationPane.RULES, "Rules") { pane = AutomationPane.RULES }
				QuietTab(pane == AutomationPane.ACTIVITY, "Activity") { pane = AutomationPane.ACTIVITY }
			}
			notice?.let { InlineNotice(it, error = true) }
			if (pane == AutomationPane.RULES) {
				val active = snapshot.rules.filterNot { it.rule.archived }
				val archived = snapshot.rules.filter { it.rule.archived }
				RulesList(
					active = active,
					archived = archived,
					archivedExpanded = archivedExpanded,
					onArchivedExpanded = { archivedExpanded = !archivedExpanded },
					onEdit = { if (it.editable) actionScope.launch { openEditor(automationEditorFromRule(it.rule)) } },
					onToggle = { state ->
						actionScope.launch { automations.setEnabled(state.rule, !state.rule.enabled).exceptionOrNull()?.let { notice = it.message } }
					},
					onRetry = { change -> actionScope.launch { automations.retry(change).exceptionOrNull()?.let { failure -> notice = failure.message } } },
					onDiscard = { change -> actionScope.launch { automations.discard(change).exceptionOrNull()?.let { failure -> notice = failure.message } } },
				)
			} else {
				ActivityList(
					runs = snapshot.runs,
					onApprove = { run -> actionScope.launch { automations.approve(run).exceptionOrNull()?.let { failure -> notice = failure.message } } },
					onDeny = { run -> actionScope.launch { automations.deny(run).exceptionOrNull()?.let { failure -> notice = failure.message } } },
					onCancel = { run -> actionScope.launch { automations.cancel(run).exceptionOrNull()?.let { failure -> notice = failure.message } } },
					onRetry = { change -> actionScope.launch { automations.retry(change).exceptionOrNull()?.let { failure -> notice = failure.message } } },
					onDiscard = { change -> actionScope.launch { automations.discard(change).exceptionOrNull()?.let { failure -> notice = failure.message } } },
				)
			}
		}
		if (pane == AutomationPane.RULES) {
			SmallFloatingActionButton(
				onClick = { actionScope.launch { openEditor(newAutomationEditor()) } },
				containerColor = MaterialTheme.colorScheme.primaryContainer,
				contentColor = MaterialTheme.colorScheme.onPrimaryContainer,
				modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp).testTag("Add automation"),
			) { Icon(Icons.Outlined.Add, contentDescription = "Add automation") }
		}
	}
}

@Composable
private fun RulesList(
	active: List<AutomationRuleState>,
	archived: List<AutomationRuleState>,
	archivedExpanded: Boolean,
	onArchivedExpanded: () -> Unit,
	onEdit: (AutomationRuleState) -> Unit,
	onToggle: (AutomationRuleState) -> Unit,
	onRetry: (AutomationChange) -> Unit,
	onDiscard: (AutomationChange) -> Unit,
) {
	if (active.isEmpty() && archived.isEmpty()) {
		EmptyAutomationState("No rules yet", "Add a rule to connect an event with a useful action.")
		return
	}
	LazyColumn(Modifier.fillMaxSize().padding(horizontal = 12.dp)) {
		items(active, key = { it.rule.id }) { state ->
			AutomationRuleRow(state, onEdit, onToggle, onRetry, onDiscard)
		}
		if (archived.isNotEmpty()) {
			item("archived-heading") {
				TextButton(onClick = onArchivedExpanded, modifier = Modifier.padding(start = 48.dp)) {
					Text(if (archivedExpanded) "Hide archived (${archived.size})" else "Archived (${archived.size})")
				}
			}
			if (archivedExpanded) {
				items(archived, key = { "archived-${it.rule.id}" }) { state ->
					AutomationRuleRow(state, onEdit, onToggle, onRetry, onDiscard)
				}
			}
		}
		item { Spacer(Modifier.height(72.dp)) }
	}
}

@Composable
private fun AutomationRuleRow(
	state: AutomationRuleState,
	onEdit: (AutomationRuleState) -> Unit,
	onToggle: (AutomationRuleState) -> Unit,
	onRetry: (AutomationChange) -> Unit,
	onDiscard: (AutomationChange) -> Unit,
) {
	val rule = state.rule
	Row(
		Modifier.fillMaxWidth().padding(vertical = 10.dp),
		horizontalArrangement = Arrangement.spacedBy(10.dp),
		verticalAlignment = Alignment.Top,
	) {
		Switch(
			checked = rule.enabled && !rule.archived,
			onCheckedChange = { onToggle(state) },
			enabled = state.editable && !rule.archived,
			modifier = Modifier.semantics { contentDescription = if (rule.enabled) "Disable ${rule.name}" else "Enable ${rule.name}" },
		)
		Column(Modifier.weight(1f)) {
			Text(rule.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
			Text(
				automationRuleSummary(rule),
				style = MaterialTheme.typography.bodyMedium,
				color = if (rule.enabled) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
			)
			Text(
				"${authorityLabel(rule.authority)} · ${if (rule.scope == AutomationScope.DEVICE) "this phone" else "Clara"}",
				style = MaterialTheme.typography.labelSmall,
				color = authorityColour(rule.authority),
			)
			state.changes.forEach { ChangeNotice(it, onRetry, onDiscard) }
		}
		IconButton(onClick = { onEdit(state) }, enabled = state.editable) {
			Icon(Icons.Outlined.Edit, contentDescription = "Edit ${rule.name}")
		}
	}
}

@Composable
private fun ActivityList(
	runs: List<AutomationRunState>,
	onApprove: (AutomationRun) -> Unit,
	onDeny: (AutomationRun) -> Unit,
	onCancel: (AutomationRun) -> Unit,
	onRetry: (AutomationChange) -> Unit,
	onDiscard: (AutomationChange) -> Unit,
) {
	if (runs.isEmpty()) {
		EmptyAutomationState("No activity yet", "Rule decisions and results will appear here.")
		return
	}
	val ordered = runs.sortedWith(compareByDescending<AutomationRunState> { it.run.requiresDecision || it.run.status == AutomationRunStatus.PENDING_EXECUTION }.thenByDescending { it.run.createdAt })
	LazyColumn(Modifier.fillMaxSize().padding(horizontal = 12.dp)) {
		items(ordered, key = { it.run.id }) { state ->
			AutomationRunRow(state, onApprove, onDeny, onCancel, onRetry, onDiscard)
		}
	}
}

@Composable
private fun AutomationRunRow(
	state: AutomationRunState,
	onApprove: (AutomationRun) -> Unit,
	onDeny: (AutomationRun) -> Unit,
	onCancel: (AutomationRun) -> Unit,
	onRetry: (AutomationChange) -> Unit,
	onDiscard: (AutomationChange) -> Unit,
) {
	val run = state.run
	Column(Modifier.fillMaxWidth().padding(vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
		Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
			Text(run.ruleName, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
			Text(formatAutomationTime(run.createdAt), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		Text("Then ${automationActionSummary(run.action.mutationValue())}", style = MaterialTheme.typography.bodyMedium)
		Text(run.status.wireValue.replace('_', ' '), style = MaterialTheme.typography.labelSmall, color = runStatusColour(run.status))
		run.error?.let { InlineNotice(it, error = true, compact = true) }
		state.changes.forEach { ChangeNotice(it, onRetry, onDiscard) }
		if (!state.deciding && !state.hasFailure) {
			Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
				if (run.requiresDecision) {
					Button(onClick = { onApprove(run) }) { Text("Approve") }
					TextButton(onClick = { onDeny(run) }) { Text("Deny") }
				} else if (run.status == AutomationRunStatus.PENDING_EXECUTION) {
					TextButton(onClick = { onCancel(run) }) { Text("Cancel") }
				}
			}
		}
	}
}

@Composable
private fun ChangeNotice(
	change: AutomationChange,
	onRetry: (AutomationChange) -> Unit,
	onDiscard: (AutomationChange) -> Unit,
) {
	val text =
		when (change.phase) {
			AutomationChangePhase.QUEUED -> "Waiting to sync"
			AutomationChangePhase.RETRYING -> "Retrying through Tor"
			AutomationChangePhase.FAILED -> change.error?.humanAutomationError() ?: "Clara rejected this change"
		}
	Row(verticalAlignment = Alignment.CenterVertically) {
		Text(
			text,
			style = MaterialTheme.typography.labelSmall,
			color = if (change.phase == AutomationChangePhase.FAILED) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
			modifier = Modifier.weight(1f),
		)
		if (change.phase == AutomationChangePhase.FAILED) {
			TextButton(onClick = { onRetry(change) }) { Text("Retry") }
			TextButton(onClick = { onDiscard(change) }) { Text("Discard") }
		}
	}
}

@Composable
private fun AutomationRuleEditor(
	state: AutomationEditorState,
	onChange: (AutomationEditorState) -> Unit,
	onClose: () -> Unit,
	onDiscard: () -> Unit,
	onSave: (AutomationEditorState) -> Unit,
	onArchive: (AutomationEditorState) -> Unit,
	notice: String?,
) {
	val focusManager = LocalFocusManager.current
	val keyboardController = LocalSoftwareKeyboardController.current
	val scrollState = rememberScrollState()
	LaunchedEffect(notice) {
		if (notice != null) scrollState.animateScrollTo(0)
	}
	Column(Modifier.fillMaxSize()) {
		Row(
			Modifier.fillMaxWidth().padding(horizontal = 4.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			IconButton(onClick = onClose) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Close automation editor") }
			Text(if (state.id == null) "New rule" else "Edit rule", style = MaterialTheme.typography.titleLarge, modifier = Modifier.semantics { heading() })
		}
		Column(
			Modifier.fillMaxSize().verticalScroll(scrollState).padding(horizontal = 16.dp, vertical = 4.dp),
			verticalArrangement = Arrangement.spacedBy(12.dp),
		) {
			notice?.let { InlineNotice(it, error = true) }
			OutlinedTextField(
				value = state.name,
				onValueChange = { onChange(state.copy(name = it)) },
				label = { Text("Name") },
				singleLine = true,
				modifier = Modifier.fillMaxWidth().testTag("Automation name"),
			)
			ToggleRow("Enabled", state.enabled) { onChange(state.copy(enabled = it)) }
			ChoiceField(
				label = "Authority",
				value = state.authority,
				choices = AutomationAuthority.entries,
				text = ::authorityLabel,
				onChoice = { onChange(state.withAuthority(it)) },
			)
			Text(authorityExplanation(state.authority), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)

			EditorSection("When")
			ChoiceField(
				label = "Trigger",
				value = state.triggerKind,
				choices = AutomationTriggerKind.entries,
				text = ::triggerKindLabel,
				onChoice = { onChange(state.withTrigger(it)) },
			)
			TriggerFields(state) { onChange(state.copy(trigger = it)) }

			EditorSection("Then")
			ChoiceField(
				label = "Action",
				value = state.actionKind,
				choices = actionKindsForAuthority(state.authority),
				text = ::actionKindLabel,
				onChoice = { onChange(state.withAction(it)) },
			)
			ActionFields(state, onChange)

			if (state.needsPhone) {
				Text("Runs on this phone", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
			} else {
				ChoiceField(
					label = "Run on",
					value = state.scope,
					choices = AutomationScope.entries,
					text = { if (it == AutomationScope.GLOBAL) "Clara" else "This phone" },
					onChoice = { onChange(state.copy(scope = it)) },
				)
			}
			NumericField("Cooldown (minutes)", (state.cooldownMs / 60_000).toString()) { value ->
				value.toLongOrNull()?.takeIf { it in 0..43_200 }?.let { onChange(state.copy(cooldownMs = it * 60_000)) }
			}
			NumericField("Keep history (days)", state.retentionDays.toString()) { value ->
				value.toIntOrNull()?.takeIf { it in 1..3_650 }?.let { onChange(state.copy(retentionDays = it)) }
			}
			Button(
				onClick = {
					focusManager.clearFocus()
					keyboardController?.hide()
					onSave(state)
				},
				modifier = Modifier.fillMaxWidth().testTag("Save automation"),
			) { Text("Save rule") }
			Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
				if (state.id != null) {
					TextButton(onClick = { onArchive(state) }) {
						Text(if (state.archived) "Restore rule" else "Archive rule")
					}
				}
				TextButton(onClick = onDiscard) { Text("Discard draft") }
			}
			Spacer(Modifier.height(24.dp))
		}
	}
}

@Composable
private fun TriggerFields(
	state: AutomationEditorState,
	onChange: (JsonObject) -> Unit,
) {
	val value = state.trigger
	when (state.triggerKind) {
		AutomationTriggerKind.TIME -> TimeTriggerFields(value, onChange)
		AutomationTriggerKind.CALENDAR -> EventTriggerFields(value, true, onChange)
		AutomationTriggerKind.TODO -> EventTriggerFields(value, false, onChange)
		AutomationTriggerKind.NOTIFICATION -> NotificationTriggerFields(value, onChange)
		AutomationTriggerKind.LOCATION -> {
			ChoiceJsonField("Transition", value, "transition", listOf("enter", "exit", "dwell"), onChange)
			StringJsonField("Saved place ID", value, "placeId", onChange)
		}
		AutomationTriggerKind.ACTIVITY -> {
			ChoiceJsonField("Transition", value, "transition", listOf("enter", "exit"), onChange)
			ListJsonField("Activities", "stationary, walking, running, cycling, driving", value, "activities", onChange)
		}
		AutomationTriggerKind.CHARGING -> {
			ChoiceJsonField("State", value, "state", listOf("connected", "disconnected"), onChange)
			OptionalIntJsonField("Battery threshold", value, "batteryPercent", 0, 100, onChange)
		}
		AutomationTriggerKind.CONNECTIVITY -> {
			ChoiceJsonField("State", value, "state", listOf("online", "offline"), onChange)
			ListJsonField("Network types", "wifi, cellular, ethernet, vpn, other", value, "networkTypes", onChange)
		}
		AutomationTriggerKind.HEALTH -> {
			ChoiceJsonField("Record event", value, "event", listOf("created", "updated"), onChange)
			ListJsonField("Health Connect record types", null, value, "recordTypes", onChange)
		}
		AutomationTriggerKind.CLARA -> ListJsonField("Clara event types", "For example chat.completed, autonomy.finished", value, "eventTypes", onChange)
	}
}

@Composable
private fun TimeTriggerFields(value: JsonObject, onChange: (JsonObject) -> Unit) {
	val at = value["at"] as? JsonObject ?: JsonObject(emptyMap())
	val date = listOf(at.int("year"), at.int("month"), at.int("day")).takeIf { it.all { part -> part != null } }?.joinToString("-") { "%02d".format(it) }.orEmpty()
	val time = at.int("hour")?.let { "%02d:%02d".format(it, at.int("minute") ?: 0) }.orEmpty()
	var rawDate by remember(date) { mutableStateOf(date) }
	var rawTime by remember(time) { mutableStateOf(time) }
	fun updateAt(next: JsonObject) = onChange(value.withValue("at", next))
	OutlinedTextField(
		value = rawDate,
		onValueChange = { raw ->
			rawDate = raw
			val parts = raw.split('-').mapNotNull(String::toIntOrNull)
			if (parts.size == 3) updateAt(at.withValue("year", JsonPrimitive(parts[0])).withValue("month", JsonPrimitive(parts[1])).withValue("day", JsonPrimitive(parts[2])))
		},
		label = { Text("Date (YYYY-MM-DD)") },
		singleLine = true,
		modifier = Modifier.fillMaxWidth(),
	)
	OutlinedTextField(
		value = rawTime,
		onValueChange = { raw ->
			rawTime = raw
			val parts = raw.split(':').mapNotNull(String::toIntOrNull)
			if (parts.size == 2) updateAt(at.withValue("hour", JsonPrimitive(parts[0])).withValue("minute", JsonPrimitive(parts[1])))
		},
		label = { Text("Time (HH:MM)") },
		singleLine = true,
		modifier = Modifier.fillMaxWidth(),
	)
	StringJsonField("Time zone", at, "timeZone", { updateAt(it) })
	JsonObjectField("Recurrence (JSCalendar, optional)", value["recurrence"] as? JsonObject, allowEmpty = true) {
		onChange(value.withValue("recurrence", it))
	}
}

@Composable
private fun EventTriggerFields(value: JsonObject, calendar: Boolean, onChange: (JsonObject) -> Unit) {
	val options = if (calendar) listOf("created", "updated", "deleted", "starting") else listOf("created", "updated", "completed", "reopened", "due")
	ChoiceJsonField(if (calendar) "Calendar event" else "Todo event", value, "event", options) { next ->
		val timed = next.string("event") == if (calendar) "starting" else "due"
		onChange(next.withValue("minutesBefore", if (timed) JsonPrimitive(next.int("minutesBefore") ?: 0) else null))
	}
	val timed = value.string("event") == if (calendar) "starting" else "due"
	if (timed) OptionalIntJsonField("Minutes before", value, "minutesBefore", 0, 43_200, onChange, optional = false)
	if (calendar) {
		StringJsonField("Title or description contains", value, "query", onChange, optional = true)
		ListJsonField("Calendar IDs", "Comma-separated", value, "calendarIds", onChange)
	} else {
		OptionalIntJsonField("Todo ID", value, "todoId", 1, Int.MAX_VALUE, onChange)
		ListJsonField("Tags", "Comma-separated", value, "tags", onChange)
	}
}

@Composable
private fun NotificationTriggerFields(value: JsonObject, onChange: (JsonObject) -> Unit) {
	ChoiceJsonField("Notification event", value, "event", listOf("posted", "updated", "removed"), onChange)
	ListJsonField("Applications", "Android package names", value, "packageNames", onChange)
	ListJsonField("Channels", null, value, "channelIds", onChange)
	ListJsonField("Categories", null, value, "categories", onChange)
	StringJsonField("Contains", value, "query", onChange, optional = true)
}

@Composable
private fun ActionFields(state: AutomationEditorState, onChange: (AutomationEditorState) -> Unit) {
	val value = state.action
	when (state.actionKind) {
		AutomationActionKind.RECORD -> Text("Record the matching event in immutable history.", color = MaterialTheme.colorScheme.onSurfaceVariant)
		AutomationActionKind.NOTIFY -> {
			StringJsonField("Title", value, "title", { onChange(state.copy(action = it)) })
			StringJsonField("Message", value, "body", { onChange(state.copy(action = it)) }, multiline = true)
			StringJsonField("Destination", value, "destination", { onChange(state.copy(action = it)) }, optional = true)
		}
		AutomationActionKind.TODO_CREATE -> {
			StringJsonField("Todo title", value, "title", { onChange(state.copy(action = it)) })
			StringJsonField("Description", value, "description", { onChange(state.copy(action = it)) }, optional = true, multiline = true)
			ListJsonField("Tags", "First tag is the main tag", value, "tags", { onChange(state.copy(action = it)) })
		}
		AutomationActionKind.ASK_CLARA -> StringJsonField("Prompt for Clara", value, "prompt", { onChange(state.copy(action = it)) }, multiline = true)
		AutomationActionKind.PHONE_COMMAND -> PhoneActionFields(state, onChange)
	}
}

@Composable
private fun PhoneActionFields(state: AutomationEditorState, onChange: (AutomationEditorState) -> Unit) {
	val request = state.action["request"] as? JsonObject ?: defaultPhoneRequest("flashlight_set")
	val kind = request.string("kind") ?: "flashlight_set"
	ChoiceField("Phone action", kind, PHONE_COMMAND_KINDS, ::phoneCommandLabel) { onChange(state.withPhoneCommand(it)) }
	fun update(next: JsonObject) = onChange(state.copy(action = state.action.withValue("request", next)))
	when (kind) {
		"message_compose" -> { StringJsonField("Recipient", request, "recipient", ::update, optional = true); StringJsonField("Message", request, "body", ::update, optional = true, multiline = true) }
		"call_prepare" -> StringJsonField("Phone number", request, "phoneNumber", ::update)
		"contact_create", "contact_edit" -> {
			if (kind == "contact_edit") StringJsonField("Contact ID", request, "contactId", ::update)
			JsonObjectField("Contact details", request["draft"] as? JsonObject) { update(request.withValue("draft", it)) }
		}
		"location_current" -> ChoiceJsonField("Precision", request, "precision", listOf("approximate", "precise"), ::update)
		"navigation_prepare" -> { ChoiceJsonField("Mode", request, "mode", listOf("show", "navigate"), ::update); StringJsonField("Destination", request, "query", ::update); StringJsonField("Label", request, "label", ::update, optional = true) }
		"alarm_set" -> { OptionalIntJsonField("Hour", request, "hour", 0, 23, ::update, false); OptionalIntJsonField("Minutes", request, "minutes", 0, 59, ::update, false); StringJsonField("Label", request, "message", ::update, optional = true); ListIntJsonField("Repeat days", "1 Monday · 7 Sunday", request, "days", ::update) }
		"timer_start" -> { OptionalIntJsonField("Seconds", request, "seconds", 1, 86_400, ::update, false); StringJsonField("Label", request, "message", ::update, optional = true) }
		"flashlight_set" -> ToggleJsonRow("Turn flashlight on", request, "enabled", ::update)
		"volume_adjust" -> { ChoiceJsonField("Stream", request, "stream", listOf("media", "ring", "notification", "alarm"), ::update); ChoiceJsonField("Action", request, "action", listOf("set", "raise", "lower", "mute", "unmute"), ::update); if (request.string("action") == "set") OptionalIntJsonField("Level", request, "levelPercent", 0, 100, ::update, false) }
		"media_control" -> { ChoiceJsonField("Control", request, "action", listOf("play", "pause", "toggle", "next", "previous", "stop"), ::update); StringJsonField("Application package", request, "packageName", ::update, optional = true) }
		"dnd_set" -> ChoiceJsonField("Mode", request, "mode", listOf("off", "priority", "alarms_only", "total_silence"), ::update)
		"app_open" -> StringJsonField("Application package", request, "packageName", ::update)
		"settings_open" -> { ChoiceJsonField("Settings page", request, "page", SETTINGS_PAGES, ::update); if (request.string("page") in setOf("app_details", "app_notifications")) StringJsonField("Application package", request, "packageName", ::update) }
		"link_open" -> StringJsonField("Web link", request, "url", ::update)
		"email_compose" -> { ListJsonField("To", "Email addresses", request, "to", ::update); ListJsonField("Cc", null, request, "cc", ::update); ListJsonField("Bcc", null, request, "bcc", ::update); StringJsonField("Subject", request, "subject", ::update, optional = true); StringJsonField("Message", request, "body", ::update, optional = true, multiline = true) }
		"contact_open" -> StringJsonField("Contact ID", request, "contactId", ::update)
		"document_open" -> { ChoiceJsonField("Source", request, "source", listOf("workspace", "asset"), ::update); StringJsonField(if (request.string("source") == "asset") "Asset ID" else "Workspace path", request, if (request.string("source") == "asset") "assetId" else "path", ::update); StringJsonField("Expected SHA-256", request, "expectedSha256", ::update, optional = true) }
		"clipboard_read" -> Text("Clipboard access remains visible and user-initiated on Android.", color = MaterialTheme.colorScheme.onSurfaceVariant)
		"clipboard_write" -> { StringJsonField("Clipboard text", request, "text", ::update, multiline = true); ToggleJsonRow("Sensitive", request, "sensitive", ::update) }
		"health_write" -> JsonObjectField("Health Connect record", request["record"] as? JsonObject) { update(request.withValue("record", it)) }
		"accessibility_workflow" -> { StringJsonField("What should happen", request, "userRequest", ::update, multiline = true); ListJsonField("Allowed application packages", null, request, "allowedPackages", ::update); ChoiceJsonField("Risk", request, "risk", listOf("ordinary", "sensitive"), ::update); JsonArrayField("Reviewed steps", request["steps"] as? JsonArray ?: JsonArray(emptyList())) { update(request.withValue("steps", it)) } }
	}
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun <T> ChoiceField(label: String, value: T, choices: List<T>, text: (T) -> String, onChoice: (T) -> Unit) {
	var expanded by remember { mutableStateOf(false) }
	ExposedDropdownMenuBox(expanded = expanded, onExpandedChange = { expanded = it }) {
		OutlinedTextField(
			value = text(value), onValueChange = {}, readOnly = true, label = { Text(label) },
			trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded) },
			modifier = Modifier.menuAnchor(MenuAnchorType.PrimaryNotEditable, enabled = true).fillMaxWidth().testTag(label),
		)
		ExposedDropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
			choices.forEach { choice -> DropdownMenuItem(text = { Text(text(choice)) }, onClick = { expanded = false; onChoice(choice) }) }
		}
	}
}

@Composable
private fun ChoiceJsonField(label: String, value: JsonObject, key: String, choices: List<String>, onChange: (JsonObject) -> Unit) {
	val current = value.string(key)?.takeIf { it in choices } ?: choices.first()
	ChoiceField(label, current, choices, { it.replace('_', ' ').replaceFirstChar(Char::uppercase) }) { onChange(value.withValue(key, JsonPrimitive(it))) }
}

@Composable
private fun StringJsonField(label: String, value: JsonObject, key: String, onChange: (JsonObject) -> Unit, optional: Boolean = false, multiline: Boolean = false) {
	OutlinedTextField(
		value = value.optionalString(key).orEmpty(),
		onValueChange = { raw -> onChange(value.withValue(key, raw.takeIf { it.isNotEmpty() || !optional }?.let(::JsonPrimitive))) },
		label = { Text(if (optional) "$label (optional)" else label) },
		minLines = if (multiline) 3 else 1,
		maxLines = if (multiline) 8 else 1,
		modifier = Modifier.fillMaxWidth().testTag(label),
	)
}

@Composable
private fun NumericField(label: String, value: String, onValue: (String) -> Unit) {
	var raw by remember(value) { mutableStateOf(value) }
	OutlinedTextField(value = raw, onValueChange = { raw = it.filter(Char::isDigit); onValue(raw) }, label = { Text(label) }, singleLine = true, modifier = Modifier.fillMaxWidth().testTag(label))
}

@Composable
private fun OptionalIntJsonField(label: String, value: JsonObject, key: String, min: Int, max: Int, onChange: (JsonObject) -> Unit, optional: Boolean = true) {
	var raw by remember(value[key]) { mutableStateOf(value.int(key)?.toString().orEmpty()) }
	OutlinedTextField(
		value = raw,
		onValueChange = {
			raw = it.filter(Char::isDigit)
			val parsed = raw.toIntOrNull()
			if (parsed == null && optional) onChange(value.withValue(key, null)) else if (parsed != null && parsed in min..max) onChange(value.withValue(key, JsonPrimitive(parsed)))
		},
		label = { Text(if (optional) "$label (optional)" else label) }, singleLine = true, modifier = Modifier.fillMaxWidth(),
	)
}

@Composable
private fun ListJsonField(label: String, hint: String?, value: JsonObject, key: String, onChange: (JsonObject) -> Unit) {
	OutlinedTextField(
		value = value.stringList(key).joinToString(", "),
		onValueChange = { onChange(value.withValue(key, stringArray(it.split(',')))) },
		label = { Text(label) }, supportingText = hint?.let { { Text(it) } }, modifier = Modifier.fillMaxWidth(),
	)
}

@Composable
private fun ListIntJsonField(label: String, hint: String?, value: JsonObject, key: String, onChange: (JsonObject) -> Unit) {
	val current = (value[key] as? JsonArray)?.mapNotNull { it.jsonPrimitive.content.toIntOrNull() }.orEmpty()
	OutlinedTextField(
		value = current.joinToString(", "),
		onValueChange = { raw -> onChange(value.withValue(key, JsonArray(raw.split(',').mapNotNull { it.trim().toIntOrNull()?.let(::JsonPrimitive) }))) },
		label = { Text(label) }, supportingText = hint?.let { { Text(it) } }, modifier = Modifier.fillMaxWidth(),
	)
}

@Composable
private fun ToggleRow(label: String, checked: Boolean, onChecked: (Boolean) -> Unit) {
	Row(Modifier.fillMaxWidth().clickable(role = Role.Switch) { onChecked(!checked) }, verticalAlignment = Alignment.CenterVertically) {
		Text(label, modifier = Modifier.weight(1f))
		Switch(checked, onCheckedChange = onChecked)
	}
}

@Composable
private fun ToggleJsonRow(label: String, value: JsonObject, key: String, onChange: (JsonObject) -> Unit) {
	ToggleRow(label, value[key]?.jsonPrimitive?.booleanOrNull == true) { onChange(value.withValue(key, JsonPrimitive(it))) }
}

@Composable
private fun JsonObjectField(label: String, value: JsonObject?, allowEmpty: Boolean = false, onChange: (JsonObject?) -> Unit) {
	var raw by remember(value) { mutableStateOf(value?.toString().orEmpty()) }
	var error by remember { mutableStateOf(false) }
	OutlinedTextField(
		value = raw,
		onValueChange = {
			raw = it
			if (allowEmpty && it.isBlank()) { error = false; onChange(null) } else {
				val parsed = runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull()
				error = parsed == null
				if (parsed != null) onChange(parsed)
			}
		},
		label = { Text(label) }, isError = error, supportingText = if (error) ({ Text("Enter a JSON object") }) else null,
		minLines = 3, maxLines = 10, modifier = Modifier.fillMaxWidth(),
	)
}

@Composable
private fun JsonArrayField(label: String, value: JsonArray, onChange: (JsonArray) -> Unit) {
	var raw by remember(value) { mutableStateOf(value.toString()) }
	var error by remember { mutableStateOf(false) }
	OutlinedTextField(
		value = raw,
		onValueChange = {
			raw = it
			val parsed = runCatching { Json.parseToJsonElement(it) as? JsonArray }.getOrNull()
			error = parsed == null
			if (parsed != null) onChange(parsed)
		},
		label = { Text(label) }, isError = error, supportingText = if (error) ({ Text("Enter a JSON array") }) else null,
		minLines = 4, maxLines = 12, modifier = Modifier.fillMaxWidth(),
	)
}

@Composable
private fun EditorSection(label: String) {
	Text(label, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(top = 6.dp).semantics { heading() })
}

@Composable
private fun EmptyAutomationState(title: String, body: String) {
	Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
		Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
			Text(title, style = MaterialTheme.typography.titleMedium)
			Text(body, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
	}
}

@Composable
private fun InlineNotice(text: String, error: Boolean, compact: Boolean = false) {
	Text(
		text,
		style = if (compact) MaterialTheme.typography.labelSmall else MaterialTheme.typography.bodySmall,
		color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
		modifier = Modifier.fillMaxWidth().padding(horizontal = if (compact) 0.dp else 16.dp, vertical = if (compact) 2.dp else 4.dp),
	)
}

@Composable private fun authorityColour(value: AutomationAuthority): Color = when (value) {
	AutomationAuthority.EXECUTION -> LocalCatppuccinColors.current.red
	AutomationAuthority.CONFIRMATION -> LocalCatppuccinColors.current.peach
	AutomationAuthority.OBSERVATION -> MaterialTheme.colorScheme.onSurfaceVariant
	else -> LocalCatppuccinColors.current.blue
}

@Composable private fun runStatusColour(value: AutomationRunStatus): Color = when (value) {
	AutomationRunStatus.FAILED, AutomationRunStatus.DENIED, AutomationRunStatus.CANCELLED -> MaterialTheme.colorScheme.error
	AutomationRunStatus.EXECUTED, AutomationRunStatus.OBSERVED -> LocalCatppuccinColors.current.green
	AutomationRunStatus.PENDING_CONFIRMATION, AutomationRunStatus.PENDING_EXECUTION, AutomationRunStatus.PREPARED -> LocalCatppuccinColors.current.yellow
	else -> MaterialTheme.colorScheme.onSurfaceVariant
}

private fun triggerKindLabel(value: AutomationTriggerKind): String = when (value) {
	AutomationTriggerKind.TIME -> "Time"
	AutomationTriggerKind.CALENDAR -> "Calendar"
	AutomationTriggerKind.TODO -> "Todo"
	AutomationTriggerKind.NOTIFICATION -> "Phone notification"
	AutomationTriggerKind.LOCATION -> "Location"
	AutomationTriggerKind.ACTIVITY -> "Activity"
	AutomationTriggerKind.CHARGING -> "Charging"
	AutomationTriggerKind.CONNECTIVITY -> "Connectivity"
	AutomationTriggerKind.HEALTH -> "Health Connect"
	AutomationTriggerKind.CLARA -> "Clara event"
}

private fun actionKindLabel(value: AutomationActionKind): String = when (value) {
	AutomationActionKind.RECORD -> "Record only"
	AutomationActionKind.NOTIFY -> "Notify"
	AutomationActionKind.TODO_CREATE -> "Create todo"
	AutomationActionKind.ASK_CLARA -> "Ask Clara"
	AutomationActionKind.PHONE_COMMAND -> "Phone action"
}

private fun phoneCommandLabel(value: String): String = value.replace('_', ' ').replaceFirstChar(Char::uppercase)
private fun formatAutomationTime(value: Long): String = DateTimeFormatter.ofPattern("MMM d, HH:mm").format(Instant.ofEpochMilli(value).atZone(ZoneId.systemDefault()))
private fun String.humanAutomationError(): String = when (this) {
	"automation_revision_conflict" -> "This rule changed elsewhere. Discard this change and edit the latest version."
	"automation_run_not_pending" -> "This decision is no longer available."
	"automation_not_found", "automation_run_not_found" -> "This automation no longer exists."
	else -> replace('_', ' ')
}

private val SETTINGS_PAGES = listOf("general", "wifi", "bluetooth", "location", "display", "sound", "notifications", "battery_saver", "privacy", "accessibility", "default_apps", "app_details", "app_notifications")
private const val AUTOMATION_EDITOR_DRAFT = "automation:editor:active"
