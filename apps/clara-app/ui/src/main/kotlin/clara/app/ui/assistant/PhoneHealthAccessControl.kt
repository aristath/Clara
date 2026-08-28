package clara.app.ui.assistant

import android.content.Context
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.health.connect.client.permission.HealthPermission
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import clara.app.system.health.PhoneHealthAccess
import clara.app.system.health.PhoneHealthAccessState
import clara.app.system.health.PhoneHealthAvailability
import clara.app.system.health.PhoneHealthCatalog
import clara.app.system.health.PhoneHealthCategory
import clara.app.system.health.PhoneHealthChangeResult
import clara.app.system.health.PhoneHealthConfiguration
import clara.app.system.health.PhoneHealthDraft
import clara.app.system.health.PhoneHealthDraftStore
import clara.app.system.health.PhoneHealthPreviewItem
import clara.app.system.health.PhoneHealthPreviewReader
import clara.app.system.health.PhoneHealthPreviewReport
import clara.app.system.health.PhoneHealthRecordDefinition
import clara.app.system.security.PhoneAccessDraftEditor
import clara.app.system.security.PhoneAccessDraftSessionStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private sealed interface PendingHealthPermissionAction {
	data class Save(
		val configuration: PhoneHealthConfiguration,
	) : PendingHealthPermissionAction

	data class Preview(
		val configuration: PhoneHealthConfiguration,
	) : PendingHealthPermissionAction
}

internal fun phoneHealthStatus(state: PhoneHealthAccessState): String {
	if (state.failedChanges > 0) return "${state.failedChanges} health changes need attention"
	state.error?.let { return it }
	when (state.availability) {
		PhoneHealthAvailability.UPDATE_REQUIRED -> return "Health Connect needs an update"
		PhoneHealthAvailability.UNAVAILABLE -> return "Health Connect is unavailable"
		PhoneHealthAvailability.AVAILABLE -> Unit
	}
	if (!state.desired.enabled) {
		return state.lastCollectedAt?.let { "Off · last collected ${it.healthRelativeTime()}" } ?: "Off · Never collected"
	}
	val desired = state.desired.readTypes.size + state.desired.writeTypes.size
	val effective = state.effective.readTypes.size + state.effective.writeTypes.size
	if (desired > 0 && effective == 0) return "Paused · Android permissions are off"
	val authority = "${state.effective.readTypes.size} read · ${state.effective.writeTypes.size} write"
	val sync = state.lastSyncedAt?.let { "synced ${it.healthRelativeTime()}" } ?: "not synced yet"
	val optionPartial =
		state.desired.historyDays != state.effective.historyDays ||
			state.desired.backgroundRead != state.effective.backgroundRead
	return if (effective < desired || optionPartial) "Partial · $authority · $sync" else "On · $authority · $sync"
}

@Composable
internal fun PhoneHealthAccessControl() {
	val context = LocalContext.current
	val lifecycleOwner = LocalLifecycleOwner.current
	val access = remember(context) { PhoneHealthAccess(context) }
	val previewReader = remember(context) { PhoneHealthPreviewReader(context) }
	val draftStore = remember(context) { PhoneHealthDraftStore(context) }
	val draftSession = remember(context) { PhoneAccessDraftSessionStore(context) }
	val restoredDraft = remember(draftStore) { draftStore.load() }
	val restoredSession = remember(draftSession) { draftSession.active() }
	val scope = rememberCoroutineScope()
	var state by remember { mutableStateOf<PhoneHealthAccessState?>(null) }
	var showPrimer by remember { mutableStateOf(false) }
	var healthDraft by remember { mutableStateOf(restoredDraft.getOrNull()) }
	var showSettings by rememberSaveable {
		mutableStateOf(healthDraft != null && restoredSession.getOrNull() == PhoneAccessDraftEditor.HEALTH_CONNECT)
	}
	var working by remember { mutableStateOf(false) }
	var feedback by remember {
		mutableStateOf(
			when {
				restoredDraft.isFailure || restoredSession.isFailure -> "The unfinished Health Connect settings could not be restored."
				restoredSession.getOrNull() == PhoneAccessDraftEditor.HEALTH_CONNECT && healthDraft == null ->
					"The active Health Connect draft is no longer available."
				else -> null
			},
		)
	}
	var settingsError by rememberSaveable { mutableStateOf<String?>(null) }
	var pendingPermissionAction by remember { mutableStateOf<PendingHealthPermissionAction?>(null) }
	var previewReport by remember { mutableStateOf<PhoneHealthPreviewReport?>(null) }
	var confirmDisable by remember { mutableStateOf(false) }
	var disableError by rememberSaveable { mutableStateOf<String?>(null) }
	var chooseDeletion by remember { mutableStateOf(false) }
	var deletionTypes by remember { mutableStateOf<Set<String>?>(emptySet()) }
	var confirmDeletion by remember { mutableStateOf(false) }
	var deletionError by rememberSaveable { mutableStateOf<String?>(null) }

	fun persistDraft(draft: PhoneHealthDraft): Boolean {
		val saved = draftStore.save(draft)
		if (saved) {
			healthDraft = draft
			settingsError = null
		} else {
			settingsError = "This Health Connect change could not be saved locally. Free storage and try again."
		}
		return saved
	}

	fun openSettings(current: PhoneHealthAccessState) {
		val configuration = current.desired.takeIf { it.enabled } ?: PhoneHealthConfiguration()
		if (
			persistDraft(healthDraft ?: PhoneHealthDraft(configuration)) &&
			draftSession.activate(PhoneAccessDraftEditor.HEALTH_CONNECT)
		) {
			showPrimer = false
			showSettings = true
		} else {
			if (settingsError == null) settingsError = "The Health Connect editor could not be marked active. Try again."
			feedback = settingsError
		}
	}

	fun clearDraftAndSession(): Boolean {
		if (!draftSession.deactivate(PhoneAccessDraftEditor.HEALTH_CONNECT)) return false
		if (draftStore.clear()) return true
		draftSession.activate(PhoneAccessDraftEditor.HEALTH_CONNECT)
		return false
	}

	fun closeSettings() {
		if (draftSession.deactivate(PhoneAccessDraftEditor.HEALTH_CONNECT)) {
			showSettings = false
		} else {
			settingsError = "The Health Connect editor state could not be closed safely. Try again."
		}
	}

	fun discardDraft() {
		if (clearDraftAndSession()) {
			healthDraft = null
			settingsError = null
			showSettings = false
		} else {
			settingsError = "The unfinished Health Connect settings could not be discarded. Try again."
		}
	}

	suspend fun refreshedState(): PhoneHealthAccessState = withContext(Dispatchers.IO) {
		access.reconcile()
		access.state()
	}

	fun refresh() {
		scope.launch { state = refreshedState() }
	}

	suspend fun save(configuration: PhoneHealthConfiguration) {
		working = true
		val result = withContext(Dispatchers.IO) { access.configure(configuration) }
		val fresh = refreshedState()
		state = fresh
		feedback = result.healthFeedback("Health access saved.")
		val desired = fresh.desired.readTypes.size + fresh.desired.writeTypes.size
		val effective = fresh.effective.readTypes.size + fresh.effective.writeTypes.size
		if (result != PhoneHealthChangeResult.INVALID && effective < desired) {
			feedback = "Saved. ${desired - effective} requested permissions remain off in Android."
		}
		working = false
		if (result.isAccepted()) {
			if (clearDraftAndSession()) {
				healthDraft = null
				settingsError = null
				showSettings = false
			} else {
				settingsError = "Health access was saved, but its local draft could not be cleared. Try cancelling again."
				showSettings = true
			}
		} else {
			settingsError = feedback
			showSettings = true
		}
	}

	suspend fun preview(configuration: PhoneHealthConfiguration) {
		working = true
		previewReport =
			withContext(Dispatchers.IO) {
				previewReader.preview(configuration.readTypes, configuration.historyDays)
			}
		state = refreshedState()
		working = false
	}

	val permissionRequest =
		rememberLauncherForActivityResult(PermissionController.createRequestPermissionResultContract()) {
			val action = pendingPermissionAction
			pendingPermissionAction = null
			scope.launch {
				when (action) {
					is PendingHealthPermissionAction.Save -> save(action.configuration)
					is PendingHealthPermissionAction.Preview -> preview(action.configuration)
					null -> state = refreshedState()
				}
			}
		}

	fun runWithPermissions(action: PendingHealthPermissionAction) {
		val current = state ?: return
		val configuration =
			when (action) {
				is PendingHealthPermissionAction.Save -> action.configuration
				is PendingHealthPermissionAction.Preview -> action.configuration
			}
		val requested =
			when (action) {
				is PendingHealthPermissionAction.Save -> access.requestedPermissions(configuration)
				is PendingHealthPermissionAction.Preview ->
					clara.app.system.health.phoneHealthPermissions(
						configuration.readTypes,
						emptySet(),
						configuration.historyDays,
						false,
					)
			}
		val missing = requested - current.grantedHealthPermissions()
		if (missing.isEmpty()) {
			scope.launch {
				when (action) {
					is PendingHealthPermissionAction.Save -> save(configuration)
					is PendingHealthPermissionAction.Preview -> preview(configuration)
				}
			}
		} else {
			pendingPermissionAction = action
			permissionRequest.launch(missing)
		}
	}

	LaunchedEffect(access) { state = refreshedState() }
	DisposableEffect(lifecycleOwner, access) {
		val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) refresh() }
		lifecycleOwner.lifecycle.addObserver(observer)
		onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
	}

	Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
		AccessRow(
			title = "Health Connect",
			status = state?.let(::phoneHealthStatus) ?: "Checking Android access…",
		) {
			OutlinedButton(
				onClick = {
					val current = state ?: return@OutlinedButton
					if (current.desired.enabled) openSettings(current) else showPrimer = true
				},
				enabled = state != null && !working,
			) { Text(if (state?.desired?.enabled == true) "Manage" else "Set up") }
		}
		feedback?.let {
			Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
	}

	if (showPrimer) {
		PhoneHealthPrimer(
			onContinue = { state?.let(::openSettings) },
			onDismiss = { showPrimer = false },
		)
	}
	state?.let { current ->
		if (showSettings) {
			PhoneHealthAccessDialog(
				state = current,
				initialDraft =
					healthDraft ?: PhoneHealthDraft(current.desired.takeIf { it.enabled } ?: PhoneHealthConfiguration()),
				working = working,
				actionError = settingsError,
				onSave = { configuration ->
					settingsError = null
					runWithPermissions(PendingHealthPermissionAction.Save(configuration))
				},
				onDraft = ::persistDraft,
				onPreview = { configuration -> runWithPermissions(PendingHealthPermissionAction.Preview(configuration)) },
				onRetry = {
					val count = access.retryFailedChanges()
					feedback = if (count == 1) "Retry queued." else "$count retries queued."
					refresh()
				},
				onOpenAndroid = { context.startActivity(HealthConnectClient.getHealthConnectManageDataIntent(context)) },
				onDisable = { disableError = null; showSettings = false; confirmDisable = true },
				onDelete = { deletionError = null; showSettings = false; chooseDeletion = true },
				onDismiss = ::closeSettings,
				onDiscard = ::discardDraft,
			)
		}
	}
	previewReport?.let { report -> PhoneHealthPreviewDialog(report, onDismiss = { previewReport = null }) }
	if (confirmDisable) {
		PhoneHealthDisableConfirmation(
			working = working,
			error = disableError,
			onConfirm = {
				working = true
				scope.launch {
					val result = withContext(Dispatchers.IO) { access.disable() }
					feedback = result.healthFeedback("Health access turned off.")
					state = refreshedState()
					working = false
					if (result.isAccepted()) {
						if (clearDraftAndSession()) {
							healthDraft = null
							disableError = null
							confirmDisable = false
						} else {
							disableError = "Health access was turned off, but its local draft could not be cleared."
							feedback = disableError
							confirmDisable = false
							showSettings = true
						}
					} else {
						disableError = feedback
					}
				}
			},
			onDismiss = { disableError = null; confirmDisable = false; showSettings = true },
		)
	}
	if (chooseDeletion) {
		PhoneHealthDeleteScopeDialog(
			onConfirm = { types -> chooseDeletion = false; deletionTypes = types; confirmDeletion = true },
			onDismiss = { chooseDeletion = false; showSettings = true },
		)
	}
	if (confirmDeletion) {
		val selected = deletionTypes.orEmpty()
		val all = deletionTypes == null
		PhoneHealthDeleteConfirmation(
			all = all,
			working = working,
			error = deletionError,
			onConfirm = {
				working = true
				scope.launch {
					val result = withContext(Dispatchers.IO) { access.deleteRetainedData(if (all) null else selected) }
					feedback = result.healthFeedback("Health data deletion queued.")
					state = refreshedState()
					working = false
					if (result.isAccepted()) {
						deletionError = null
						confirmDeletion = false
						deletionTypes = emptySet()
					} else {
						deletionError = feedback
					}
				}
			},
			onDismiss = {
				deletionError = null
				confirmDeletion = false
				deletionTypes = emptySet()
				chooseDeletion = true
			},
		)
	}
}

@Composable
internal fun PhoneHealthDisableConfirmation(
	working: Boolean = false,
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = { if (!working) onDismiss() },
		title = { Text("Turn off Health Connect?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("Clara will stop reading and writing every health type. Clara’s retained health copies are removed; records in Health Connect stay untouched.")
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm, enabled = !working) { Text(if (working) "Working…" else "Turn off") } },
		dismissButton = { TextButton(onClick = onDismiss, enabled = !working) { Text("Keep on") } },
	)
}

@Composable
internal fun PhoneHealthDeleteConfirmation(
	all: Boolean,
	working: Boolean = false,
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = { if (!working) onDismiss() },
		title = { Text(if (all) "Delete all Clara health data?" else "Delete selected health data?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("This removes Clara’s retained copies${if (all) "" else " for the selected categories"}. Android permissions and original Health Connect records stay unchanged.")
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm, enabled = !working) { Text(if (working) "Working…" else "Delete") } },
		dismissButton = { TextButton(onClick = onDismiss, enabled = !working) { Text("Cancel") } },
	)
}

@Composable
internal fun PhoneHealthPrimer(
	onContinue: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Health Connect") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("Choose every health type Clara may read or write. Nothing is selected by default, and Android asks for the same exact permissions.")
				Text("Clara keeps encrypted sync state on this phone and sends approved records only to your paired Clara over Tor. You can preview representative data before saving.")
				Text(
					"Health context can support questions, trends, routines, and reminders. Clara is not medical diagnosis or emergency monitoring.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
				Text("Writing is separately authorized by type and every proposed record requires strong biometric confirmation.", style = MaterialTheme.typography.bodySmall)
			}
		},
		confirmButton = { TextButton(onClick = onContinue) { Text("Choose access") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
internal fun PhoneHealthAccessDialog(
	state: PhoneHealthAccessState,
	initialDraft: PhoneHealthDraft =
		PhoneHealthDraft(state.desired.takeIf { it.enabled } ?: PhoneHealthConfiguration()),
	working: Boolean,
	actionError: String? = null,
	onSave: (PhoneHealthConfiguration) -> Unit,
	onDraft: (PhoneHealthDraft) -> Boolean = { true },
	onPreview: (PhoneHealthConfiguration) -> Unit,
	onRetry: () -> Unit,
	onOpenAndroid: () -> Unit,
	onDisable: () -> Unit,
	onDelete: () -> Unit,
	onDismiss: () -> Unit,
	onDiscard: () -> Unit = onDismiss,
) {
	var form by remember(initialDraft) { mutableStateOf(initialDraft) }
	val draft = form.configuration
	val retention = form.retentionInput
	var historyMenu by remember { mutableStateOf(false) }
	fun updateDraft(
		configuration: PhoneHealthConfiguration = draft,
		retentionInput: String = retention,
	) {
		val next = PhoneHealthDraft(configuration, retentionInput)
		if (onDraft(next)) form = next
	}
	val retentionDays = retention.toIntOrNull()?.takeIf { it in 1..3_650 }
	val hasScopes = draft.readTypes.isNotEmpty() || draft.writeTypes.isNotEmpty()
	val validDraft = hasScopes && retentionDays != null
	val effectiveDraft =
		draft.copy(
			enabled = hasScopes,
			historyDays = if (state.historyReadSupported) draft.historyDays else minOf(draft.historyDays, 30),
			backgroundRead = draft.backgroundRead && state.backgroundReadSupported,
			retentionDays = retentionDays ?: draft.retentionDays,
		)
	Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
		Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
			Column(Modifier.fillMaxSize()) {
				Row(
					modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
					verticalAlignment = Alignment.CenterVertically,
				) {
					TextButton(onClick = onDiscard, enabled = !working) { Text("Cancel") }
					Text("Health access", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
					TextButton(onClick = { onSave(effectiveDraft) }, enabled = validDraft && !working) { Text("Save") }
				}
				HorizontalDivider()
				LazyColumn(
					modifier = Modifier.fillMaxSize().testTag("health-settings-list"),
					verticalArrangement = Arrangement.spacedBy(12.dp),
				) {
					item {
						Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
							Text(phoneHealthStatus(state), style = MaterialTheme.typography.bodyMedium)
							actionError?.takeUnless { it == state.error }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
							Text("Read lets Clara use a type as context. Write lets Clara propose new records; each write still needs biometric confirmation.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
							if (!hasScopes) Text("Select at least one read or write type.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
						}
					}
					PhoneHealthCategory.entries.forEach { category ->
						val definitions = PhoneHealthCatalog.records.filter { it.category == category }
						item(key = "category-${category.name}") {
							HealthCategoryHeader(category, definitions, draft) { reads, writes ->
								updateDraft(
									draft.copy(
										enabled = reads.isNotEmpty() || writes.isNotEmpty(),
										readTypes = reads,
										writeTypes = writes,
										backgroundRead = draft.backgroundRead && reads.isNotEmpty(),
									),
								)
							}
						}
						items(definitions, key = PhoneHealthRecordDefinition::id) { definition ->
							HealthTypeRow(
								definition = definition,
								read = definition.id in draft.readTypes,
								write = definition.id in draft.writeTypes,
								onRead = { selected ->
									val reads = if (selected) draft.readTypes + definition.id else draft.readTypes - definition.id
									updateDraft(
										draft.copy(
											enabled = reads.isNotEmpty() || draft.writeTypes.isNotEmpty(),
											readTypes = reads,
											backgroundRead = draft.backgroundRead && reads.isNotEmpty(),
										),
									)
								},
								onWrite = { selected ->
									val writes = if (selected) draft.writeTypes + definition.id else draft.writeTypes - definition.id
									updateDraft(draft.copy(enabled = draft.readTypes.isNotEmpty() || writes.isNotEmpty(), writeTypes = writes))
								},
							)
						}
					}
					item {
						Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
							Text("History and retention", style = MaterialTheme.typography.titleMedium)
							Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
								Column(Modifier.weight(1f)) {
									Text("History range")
									Text(if (draft.historyDays == 3_650) "Up to 10 years" else "Last ${draft.historyDays} days", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
								}
								Column {
									TextButton(onClick = { historyMenu = true }) { Text("Change") }
									DropdownMenu(expanded = historyMenu, onDismissRequest = { historyMenu = false }) {
										PhoneHealthConfiguration.HISTORY_DAYS.sorted().forEach { days ->
											DropdownMenuItem(
												text = { Text(if (days == 3_650) "10 years" else "$days days") },
												enabled = days <= 30 || state.historyReadSupported,
												onClick = {
													updateDraft(draft.copy(historyDays = days))
													historyMenu = false
												},
											)
										}
									}
								}
							}
							Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
								Column(Modifier.weight(1f)) {
									Text("Background updates")
									Text(if (state.backgroundReadSupported) "Collected by Android’s battery-managed work" else "Not supported by this device", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
								}
								Switch(
									checked = draft.backgroundRead,
									onCheckedChange = { updateDraft(draft.copy(backgroundRead = it)) },
									enabled = state.backgroundReadSupported && draft.readTypes.isNotEmpty(),
								)
							}
							OutlinedTextField(
								value = retention,
								onValueChange = { value ->
									if (value.length <= 4 && value.all(Char::isDigit)) {
										val parsed = value.toIntOrNull()?.takeIf { it in 1..3_650 }
										updateDraft(draft.copy(retentionDays = parsed ?: draft.retentionDays), value)
									}
								},
								label = { Text("Retain Clara copies for days") },
								supportingText = { Text("1–3650 days. Health Connect keeps its own records independently.") },
								isError = retentionDays == null,
								keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
								modifier = Modifier.fillMaxWidth().testTag("health-retention"),
							)
						}
					}
					item {
						Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
							Text("Data and permissions", style = MaterialTheme.typography.titleMedium)
							Text(healthDataStatus(state), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
							Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
								Button(onClick = { onPreview(effectiveDraft) }, enabled = draft.readTypes.isNotEmpty() && retentionDays != null && !working) { Text("Preview data") }
								if (working) CircularProgressIndicator(Modifier.size(24.dp))
							}
							TextButton(onClick = onOpenAndroid) { Text("Android Health Connect permissions") }
							if (state.failedChanges > 0) TextButton(onClick = onRetry) { Text("Retry failed changes") }
							TextButton(onClick = onDelete) { Text("Delete Clara health data") }
							if (state.desired.enabled) TextButton(onClick = onDisable) { Text("Turn off Health Connect") }
							Text("Deleting Clara’s copies never deletes records from Health Connect. Changing Android permissions there is reflected here when you return.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
						}
					}
					item { Text("", modifier = Modifier.padding(bottom = 24.dp)) }
				}
			}
		}
	}
}

@Composable
private fun HealthCategoryHeader(
	category: PhoneHealthCategory,
	definitions: List<PhoneHealthRecordDefinition>,
	draft: PhoneHealthConfiguration,
	onScopes: (Set<String>, Set<String>) -> Unit,
) {
	val ids = definitions.mapTo(sortedSetOf(), PhoneHealthRecordDefinition::id)
	val allRead = ids.all(draft.readTypes::contains)
	val allWrite = ids.all(draft.writeTypes::contains)
	Row(
		Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 8.dp),
		verticalAlignment = Alignment.CenterVertically,
	) {
		Text(category.healthLabel(), style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
		Column(horizontalAlignment = Alignment.CenterHorizontally) {
			Text("Read", style = MaterialTheme.typography.labelSmall)
			Checkbox(
				checked = allRead,
				onCheckedChange = { selected -> onScopes(if (selected) draft.readTypes + ids else draft.readTypes - ids, draft.writeTypes) },
				modifier = Modifier.testTag("health-read-all-${category.name.lowercase()}"),
			)
		}
		Column(horizontalAlignment = Alignment.CenterHorizontally) {
			Text("Write", style = MaterialTheme.typography.labelSmall)
			Checkbox(
				checked = allWrite,
				onCheckedChange = { selected -> onScopes(draft.readTypes, if (selected) draft.writeTypes + ids else draft.writeTypes - ids) },
				modifier = Modifier.testTag("health-write-all-${category.name.lowercase()}"),
			)
		}
	}
}

@Composable
private fun HealthTypeRow(
	definition: PhoneHealthRecordDefinition,
	read: Boolean,
	write: Boolean,
	onRead: (Boolean) -> Unit,
	onWrite: (Boolean) -> Unit,
) {
	Row(
		Modifier.fillMaxWidth().padding(start = 24.dp, end = 8.dp),
		verticalAlignment = Alignment.CenterVertically,
	) {
		Text(definition.label, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
		Checkbox(checked = read, onCheckedChange = onRead, modifier = Modifier.testTag("health-read-${definition.id}"))
		Checkbox(checked = write, onCheckedChange = onWrite, modifier = Modifier.testTag("health-write-${definition.id}"))
	}
}

@Composable
internal fun PhoneHealthPreviewDialog(
	report: PhoneHealthPreviewReport,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Health data preview") },
		text = {
			LazyColumn(verticalArrangement = Arrangement.spacedBy(12.dp)) {
				if (report.unavailableTypes.isNotEmpty()) {
					item {
						Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
							Text("Read permission is off", color = MaterialTheme.colorScheme.error)
							report.unavailableTypes.sortedByHealthLabel().forEach { type ->
								Text(type.healthTypeLabel(), style = MaterialTheme.typography.bodySmall)
							}
						}
					}
				}
				if (report.errors.isNotEmpty()) {
					item {
						Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
							Text("Some data could not be read", color = MaterialTheme.colorScheme.error)
							report.errors.entries.sortedBy { it.key.healthTypeLabel() }.forEach { (type, message) ->
								Text("${type.healthTypeLabel()} · $message", style = MaterialTheme.typography.bodySmall)
							}
						}
					}
				}
				if (report.items.isEmpty()) {
					item { Text("No representative records were found in the selected history range.") }
				}
				items(report.items, key = PhoneHealthPreviewItem::recordType) { item ->
					Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
						Text(item.label, style = MaterialTheme.typography.titleSmall)
						Text(healthPreviewValueSummary(item.values), style = MaterialTheme.typography.bodyMedium)
						Text("${healthTimestamp(item.occurredAt)} · ${item.dataOriginPackage.ifBlank { "Source unavailable" }}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
					}
				}
			}
		},
		confirmButton = { TextButton(onClick = onDismiss) { Text("Done") } },
	)
}

@Composable
internal fun PhoneHealthDeleteScopeDialog(
	onConfirm: (Set<String>?) -> Unit,
	onDismiss: () -> Unit,
) {
	var categories by remember { mutableStateOf(emptySet<PhoneHealthCategory>()) }
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Delete Clara health data") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
				Text("Choose categories, or delete every retained health record. Access and Health Connect originals stay unchanged.")
				PhoneHealthCategory.entries.forEach { category ->
					Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
						Checkbox(
							checked = category in categories,
							onCheckedChange = { selected -> categories = if (selected) categories + category else categories - category },
							modifier = Modifier.testTag("health-delete-${category.name.lowercase()}"),
						)
						Text(category.healthLabel())
					}
				}
				TextButton(onClick = { onConfirm(null) }) { Text("Delete all health data") }
			}
		},
		confirmButton = {
			TextButton(
				onClick = {
					val types = PhoneHealthCatalog.records.filter { it.category in categories }.mapTo(sortedSetOf()) { it.id }
					onConfirm(types)
				},
				enabled = categories.isNotEmpty(),
			) { Text("Continue") }
		},
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

internal fun healthPreviewValueSummary(values: JsonObject): String =
	values.entries.joinToString(" · ") { (key, value) -> "${key.healthValueLabel()} ${value.healthValue()}" }.ifBlank { "No values" }

private fun String.healthTypeLabel(): String = PhoneHealthCatalog.get(this)?.label ?: this

private fun Set<String>.sortedByHealthLabel(): List<String> = sortedBy(String::healthTypeLabel)

private fun JsonElement.healthValue(): String =
	when (this) {
		JsonNull -> "—"
		is JsonPrimitive -> content
		is JsonArray -> if (isEmpty()) "none" else "$size ${if (size == 1) "entry" else "entries"}"
		is JsonObject -> "$size values"
	}

private fun String.healthValueLabel(): String =
	when (this) {
		"kilocalories" -> "Energy"
		"meters" -> "Distance"
		"kilograms" -> "Weight"
		"liters" -> "Volume"
		"percentage" -> "Percent"
		"beatsPerMinute" -> "Heart rate"
		else -> replace(Regex("([a-z])([A-Z])"), "$1 $2").replace('_', ' ').replaceFirstChar(Char::uppercase)
	}

private fun PhoneHealthCategory.healthLabel(): String =
	when (this) {
		PhoneHealthCategory.ACTIVITY -> "Activity"
		PhoneHealthCategory.EXERCISE -> "Exercise"
		PhoneHealthCategory.SLEEP -> "Sleep"
		PhoneHealthCategory.VITALS -> "Vitals"
		PhoneHealthCategory.BODY_MEASUREMENTS -> "Body measurements"
		PhoneHealthCategory.NUTRITION -> "Nutrition & hydration"
		PhoneHealthCategory.REPRODUCTIVE -> "Reproductive health"
	}

private fun PhoneHealthAccessState.grantedHealthPermissions(): Set<String> =
	buildSet {
		PhoneHealthCatalog.records.forEach { definition ->
			val grant = typeGrants[definition.id]
			if (grant?.read == true) add(definition.readPermission)
			if (grant?.write == true) add(definition.writePermission)
		}
		if (historyReadGranted) add(HealthPermission.PERMISSION_READ_HEALTH_DATA_HISTORY)
		if (backgroundReadGranted) add(HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND)
	}

private fun healthDataStatus(state: PhoneHealthAccessState): String =
	listOfNotNull(
		state.lastCollectedAt?.let { "Collected ${it.healthRelativeTime()}" } ?: "Never collected",
		state.lastSyncedAt?.let { "synced ${it.healthRelativeTime()}" } ?: "not synced",
		state.pendingChanges.takeIf { it > 0 }?.let { "$it queued" },
		state.failedChanges.takeIf { it > 0 }?.let { "$it failed" },
	).joinToString(" · ")

private fun healthTimestamp(value: Long): String =
	DateTimeFormatter.ofPattern("d MMM yyyy, HH:mm").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(value))

private fun Long.healthRelativeTime(now: Long = System.currentTimeMillis()): String {
	val elapsed = (now - this).coerceAtLeast(0)
	return when {
		elapsed < 60_000 -> "just now"
		elapsed < 3_600_000 -> "${elapsed / 60_000}m ago"
		elapsed < 86_400_000 -> "${elapsed / 3_600_000}h ago"
		elapsed < 604_800_000 -> "${elapsed / 86_400_000}d ago"
		else -> healthTimestamp(this)
	}
}

private fun PhoneHealthChangeResult.healthFeedback(success: String): String =
	when (this) {
		PhoneHealthChangeResult.QUEUED -> success
		PhoneHealthChangeResult.UNCHANGED -> "Health access is already up to date."
		PhoneHealthChangeResult.INVALID -> "Health access could not be changed."
		PhoneHealthChangeResult.PLATFORM_UNAVAILABLE -> "Health Connect is unavailable on this device."
	}

private fun PhoneHealthChangeResult.isAccepted(): Boolean =
	this == PhoneHealthChangeResult.QUEUED || this == PhoneHealthChangeResult.UNCHANGED
