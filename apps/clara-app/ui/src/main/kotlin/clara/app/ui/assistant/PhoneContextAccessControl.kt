package clara.app.ui.assistant

import android.Manifest
import android.content.Context
import android.content.Intent
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import clara.app.system.context.ApprovedBluetoothDevice
import clara.app.system.context.PhoneContextAccess
import clara.app.system.context.PhoneContextAccessState
import clara.app.system.context.PhoneContextChangeResult
import clara.app.system.context.PhoneContextConfiguration
import clara.app.system.context.PhoneContextDraftStore
import clara.app.system.context.PhoneContextPermissions
import clara.app.system.context.PhoneContextPreview
import clara.app.system.context.PhoneLocationMode
import clara.app.system.context.PhoneLocationPrecision
import clara.app.system.context.PhoneLocationPreview
import clara.app.system.context.PhonePlace
import clara.app.system.context.PhonePlaceDraft
import clara.app.system.context.PhonePlaceDraftStore
import clara.app.system.security.PhoneAccessDraftEditor
import clara.app.system.security.PhoneAccessDraftSessionStore
import kotlinx.coroutines.launch

internal enum class PhoneContextPermissionStep {
	LOCATION,
	BACKGROUND_LOCATION,
	ACTIVITY,
	BLUETOOTH,
}

internal fun requiredPhoneContextPermission(
	configuration: PhoneContextConfiguration,
	permissions: PhoneContextPermissions,
): PhoneContextPermissionStep? =
	when {
		configuration.locationMode != PhoneLocationMode.OFF && !permissions.coarseLocation && !permissions.preciseLocation ->
			PhoneContextPermissionStep.LOCATION
		configuration.locationMode != PhoneLocationMode.OFF &&
			configuration.precision == PhoneLocationPrecision.PRECISE && !permissions.preciseLocation ->
			PhoneContextPermissionStep.LOCATION
		configuration.locationMode == PhoneLocationMode.BACKGROUND && !permissions.backgroundLocation ->
			PhoneContextPermissionStep.BACKGROUND_LOCATION
		configuration.activityEnabled && !permissions.activityRecognition -> PhoneContextPermissionStep.ACTIVITY
		configuration.bluetoothEnabled && !permissions.bluetoothConnect -> PhoneContextPermissionStep.BLUETOOTH
		else -> null
	}

internal fun phoneContextStatus(state: PhoneContextAccessState): String {
	if (!state.consented) return "Off · Never collected"
	if (state.pausedReasons.isNotEmpty()) {
		val reason = if (state.pausedReasons.size == 1) state.pausedReasons.single() else "${state.pausedReasons.size} access settings need attention"
		return "Paused · $reason"
	}
	val scopes =
		buildList {
			when (state.effective.locationMode) {
				PhoneLocationMode.OFF -> Unit
				PhoneLocationMode.ON_DEMAND -> add("On demand")
				PhoneLocationMode.BACKGROUND -> add("Background")
			}
			if (state.effective.activityEnabled) add("Activity")
			if (state.effective.deviceStateEnabled) add("Device")
		}
	val precision =
		if (state.effective.locationMode == PhoneLocationMode.OFF) null
		else if (state.effective.precision == PhoneLocationPrecision.PRECISE) "Precise" else "Approximate"
	val collected = state.lastCollectedAt?.compactRelativeTime() ?: "Never collected"
	return listOfNotNull(scopes.takeIf { it.isNotEmpty() }?.joinToString(" + "), precision, collected)
		.ifEmpty { listOf("Off", collected) }
		.joinToString(" · ")
}

@Composable
internal fun PhoneContextAccessControl() {
	val context = LocalContext.current
	val lifecycleOwner = LocalLifecycleOwner.current
	val access = remember(context) { PhoneContextAccess(context) }
	val preview = remember(context) { PhoneContextPreview(context) }
	val draftStore = remember(context) { PhoneContextDraftStore(context) }
	val placeDraftStore = remember(context) { PhonePlaceDraftStore(context) }
	val draftSession = remember(context) { PhoneAccessDraftSessionStore(context) }
	val restoredDraft = remember(draftStore) { draftStore.loadConfiguration() }
	val restoredPlaceDraft = remember(placeDraftStore) { placeDraftStore.load() }
	val restoredSession = remember(draftSession) { draftSession.active() }
	var state by remember(access) { mutableStateOf(access.state()) }
	var showPrimer by remember { mutableStateOf(false) }
	var contextDraft by remember { mutableStateOf(restoredDraft.getOrNull()) }
	var showSettings by rememberSaveable {
		mutableStateOf(contextDraft != null && restoredSession.getOrNull() == PhoneAccessDraftEditor.PHONE_CONTEXT)
	}
	var placeDraft by remember { mutableStateOf(restoredPlaceDraft.getOrNull()) }
	var showPlaceEditor by rememberSaveable {
		mutableStateOf(placeDraft != null && restoredSession.getOrNull() == PhoneAccessDraftEditor.NAMED_PLACE)
	}
	var permissionStep by remember { mutableStateOf<PhoneContextPermissionStep?>(null) }
	var pendingConfiguration by remember { mutableStateOf<PhoneContextConfiguration?>(null) }
	var waitingForBackgroundSettings by remember { mutableStateOf(false) }
	var feedback by remember {
		mutableStateOf(
			when {
				restoredDraft.isFailure || restoredPlaceDraft.isFailure || restoredSession.isFailure ->
					"The unfinished phone-context settings could not be restored."
				restoredSession.getOrNull() == PhoneAccessDraftEditor.PHONE_CONTEXT && contextDraft == null ->
					"The active phone-context draft is no longer available."
				restoredSession.getOrNull() == PhoneAccessDraftEditor.NAMED_PLACE && placeDraft == null ->
					"The active named-place draft is no longer available."
				else -> null
			},
		)
	}
	var confirmDisable by remember { mutableStateOf(false) }
	var settingsError by rememberSaveable { mutableStateOf<String?>(null) }
	var disableError by rememberSaveable { mutableStateOf<String?>(null) }
	var chooseDeleteScope by remember { mutableStateOf(false) }
	var deleteScope by remember { mutableStateOf<String?>(null) }
	var deleteError by rememberSaveable { mutableStateOf<String?>(null) }
	var placeError by rememberSaveable { mutableStateOf<String?>(null) }
	var removingPlace by remember { mutableStateOf<PhonePlace?>(null) }
	var removePlaceError by rememberSaveable { mutableStateOf<String?>(null) }

	fun persistDraft(configuration: PhoneContextConfiguration): Boolean {
		val saved = draftStore.saveConfiguration(configuration)
		if (saved) {
			contextDraft = configuration
			settingsError = null
		} else {
			settingsError = "This phone-context change could not be saved locally. Free storage and try again."
		}
		return saved
	}

	fun openSettings() {
		val configuration = contextDraft ?: state.desired
		if (persistDraft(configuration) && draftSession.activate(PhoneAccessDraftEditor.PHONE_CONTEXT)) {
			showPrimer = false
			showSettings = true
		} else {
			if (settingsError == null) settingsError = "The phone-context editor could not be marked active. Try again."
			feedback = settingsError
		}
	}

	fun persistPlaceDraft(draft: PhonePlaceDraft): Boolean {
		val saved = placeDraftStore.save(draft)
		if (saved) {
			placeDraft = draft
			placeError = null
		} else {
			placeError = "This named-place change could not be saved locally. Free storage and try again."
		}
		return saved
	}

	fun openPlaceEditor(place: PhonePlace?) {
		val existing = placeDraft
		val draft =
			if (existing != null && existing.isNew == (place == null) && (place == null || existing.id == place.id)) existing
			else PhonePlaceDraft.from(place)
		if (persistPlaceDraft(draft) && draftSession.activate(PhoneAccessDraftEditor.NAMED_PLACE)) {
			showSettings = false
			showPlaceEditor = true
		} else {
			if (placeError == null) placeError = "The named-place editor could not be marked active. Try again."
			feedback = placeError
		}
	}

	fun returnToContextEditor(): Boolean {
		if (contextDraft == null && !persistDraft(state.desired)) {
			placeError = settingsError
			return false
		}
		if (!draftSession.activate(PhoneAccessDraftEditor.PHONE_CONTEXT)) {
			placeError = "The phone-context editor could not be restored safely. Try again."
			return false
		}
		return true
	}

	fun closePlaceEditor() {
		if (returnToContextEditor()) {
			placeError = null
			showPlaceEditor = false
			showSettings = true
		}
	}

	fun discardPlaceDraft() {
		if (!returnToContextEditor()) return
		if (placeDraftStore.clear()) {
			placeDraft = null
			placeError = null
			showPlaceEditor = false
			showSettings = true
		} else {
			draftSession.activate(PhoneAccessDraftEditor.NAMED_PLACE)
			placeError = "The unfinished named-place change could not be discarded. Try again."
		}
	}

	fun clearDraftAndSession(): Boolean {
		if (!draftSession.deactivate(PhoneAccessDraftEditor.PHONE_CONTEXT)) return false
		if (draftStore.clearConfiguration()) return true
		draftSession.activate(PhoneAccessDraftEditor.PHONE_CONTEXT)
		return false
	}

	fun closeSettings() {
		if (draftSession.deactivate(PhoneAccessDraftEditor.PHONE_CONTEXT)) {
			showSettings = false
		} else {
			settingsError = "The phone-context editor state could not be closed safely. Try again."
		}
	}

	fun discardDraft() {
		if (clearDraftAndSession()) {
			contextDraft = null
			settingsError = null
			showSettings = false
		} else {
			settingsError = "The unfinished phone-context settings could not be discarded. Try again."
		}
	}

	fun refresh() {
		access.reconcile()
		state = access.state()
	}

	fun finishConfiguration(configuration: PhoneContextConfiguration) {
		val result = access.configure(configuration)
		when (result) {
			PhoneContextChangeResult.QUEUED -> feedback = "Phone context changes queued for Clara."
			PhoneContextChangeResult.UNCHANGED -> feedback = "Phone context is up to date."
			PhoneContextChangeResult.FOREGROUND_LOCATION_REQUIRED,
			PhoneContextChangeResult.PRECISE_LOCATION_REQUIRED,
			PhoneContextChangeResult.BACKGROUND_LOCATION_REQUIRED,
			PhoneContextChangeResult.ACTIVITY_PERMISSION_REQUIRED,
			PhoneContextChangeResult.BLUETOOTH_PERMISSION_REQUIRED,
			-> {
				permissionStep = requiredPhoneContextPermission(configuration, access.permissions())
				return
			}
			PhoneContextChangeResult.INVALID -> feedback = "Phone context changes could not be saved. Try again."
		}
		pendingConfiguration = null
		state = access.state()
		if (result.isAccepted()) {
			if (clearDraftAndSession()) {
				contextDraft = null
				settingsError = null
				showSettings = false
			} else {
				settingsError = "Phone-context access was saved, but its local draft could not be cleared. Try closing again."
				showSettings = true
			}
		} else {
			settingsError = feedback
			showSettings = true
		}
	}

	fun advanceConfiguration(configuration: PhoneContextConfiguration) {
		val required = requiredPhoneContextPermission(configuration, access.permissions())
		if (required == null) {
			finishConfiguration(configuration)
		} else {
			showSettings = false
			permissionStep = required
		}
	}

	fun continueAfterPermission(step: PhoneContextPermissionStep) {
		state = access.state()
		val configuration = pendingConfiguration ?: return
		val stillRequired = requiredPhoneContextPermission(configuration, state.permissions)
		if (stillRequired == step) {
			feedback =
				when (step) {
					PhoneContextPermissionStep.LOCATION -> "Location access remains off."
					PhoneContextPermissionStep.BACKGROUND_LOCATION -> "Background location remains off."
					PhoneContextPermissionStep.ACTIVITY -> "Activity recognition remains off."
					PhoneContextPermissionStep.BLUETOOTH -> "Nearby-device access remains off."
				}
			pendingConfiguration = null
			showSettings = true
			return
		}
		if (step == PhoneContextPermissionStep.BLUETOOTH && configuration.approvedBluetoothDevices.isEmpty()) {
			feedback = "Nearby-device access is allowed. Choose which paired devices Clara may recognize."
			pendingConfiguration = null
			showSettings = true
			return
		}
		advanceConfiguration(configuration)
	}

	val locationPermission =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
			continueAfterPermission(PhoneContextPermissionStep.LOCATION)
		}
	val activityPermission =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
			continueAfterPermission(PhoneContextPermissionStep.ACTIVITY)
		}
	val bluetoothPermission =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
			continueAfterPermission(PhoneContextPermissionStep.BLUETOOTH)
		}

	DisposableEffect(lifecycleOwner, access, waitingForBackgroundSettings) {
		val observer =
			LifecycleEventObserver { _, event ->
				if (event == Lifecycle.Event.ON_RESUME) {
					refresh()
					if (waitingForBackgroundSettings) {
						waitingForBackgroundSettings = false
						continueAfterPermission(PhoneContextPermissionStep.BACKGROUND_LOCATION)
					}
				}
			}
		lifecycleOwner.lifecycle.addObserver(observer)
		onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
	}

	Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
		AccessRow(
			title = "Location & device context",
			status = phoneContextStatus(state),
		) {
			OutlinedButton(onClick = { if (state.consented) openSettings() else showPrimer = true }) {
				Text(if (state.consented) "Manage" else "Set up")
			}
		}
		feedback?.let {
			Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
	}

	if (showPrimer) {
		PhoneContextPrimer(
			onContinue = ::openSettings,
			onDismiss = { showPrimer = false },
		)
	}
	if (showSettings) {
		PhoneContextDialog(
			state = state,
			initialDraft = contextDraft ?: state.desired,
			actionError = settingsError,
			availableBluetoothDevices = access.availableBluetoothDevices(),
			previewCurrent = preview::currentLocation,
			onSave = { configuration ->
				settingsError = null
				pendingConfiguration = configuration
				advanceConfiguration(configuration)
			},
			onDraft = ::persistDraft,
			onEditPlace = ::openPlaceEditor,
			onAddPlace = { openPlaceEditor(null) },
			onRemovePlace = { removePlaceError = null; removingPlace = it; showSettings = false },
			onDisable = { disableError = null; showSettings = false; confirmDisable = true },
			onDelete = { deleteError = null; showSettings = false; chooseDeleteScope = true },
			onRetry = {
				val count = access.retryFailedChanges()
				feedback = if (count == 1) "Retry queued." else "$count retries queued."
				state = access.state()
			},
			onDismiss = ::closeSettings,
			onCancel = ::discardDraft,
		)
	}
	permissionStep?.let { step ->
		PhoneContextPermissionPrimer(
			step = step,
			sampleIntervalMinutes = pendingConfiguration?.sampleIntervalMinutes ?: state.desired.sampleIntervalMinutes,
			onContinue = {
				permissionStep = null
				when (step) {
					PhoneContextPermissionStep.LOCATION ->
						locationPermission.launch(
							arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION),
						)
					PhoneContextPermissionStep.ACTIVITY -> activityPermission.launch(Manifest.permission.ACTIVITY_RECOGNITION)
					PhoneContextPermissionStep.BLUETOOTH -> bluetoothPermission.launch(Manifest.permission.BLUETOOTH_CONNECT)
					PhoneContextPermissionStep.BACKGROUND_LOCATION -> {
						waitingForBackgroundSettings = true
						context.startActivity(context.applicationSettingsIntent())
					}
				}
			},
			onDismiss = {
				permissionStep = null
				pendingConfiguration = null
				showSettings = true
			},
		)
	}
	if (confirmDisable) {
		AlertDialog(
			onDismissRequest = { disableError = null; confirmDisable = false; showSettings = true },
			title = { Text("Turn off phone context?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("Clara will stop collecting location, activity, device, and approved Bluetooth context. Existing retained history remains until it expires or you delete it.")
					disableError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(onClick = {
					val result = access.disable()
					feedback = result.phoneContextFeedback("Phone context turned off.")
					refresh()
					if (result.isAccepted()) {
						if (clearDraftAndSession()) {
							contextDraft = null
							disableError = null
							confirmDisable = false
						} else {
							disableError = "Phone context was turned off, but its local draft could not be cleared."
							feedback = disableError
							confirmDisable = false
							showSettings = true
						}
					} else {
						disableError = feedback
					}
				}) { Text("Turn off") }
			},
			dismissButton = { TextButton(onClick = { disableError = null; confirmDisable = false; showSettings = true }) { Text("Keep on") } },
		)
	}
	if (chooseDeleteScope) {
		PhoneContextDeleteScopeDialog(
			onChoose = { chooseDeleteScope = false; deleteScope = it },
			onDismiss = { chooseDeleteScope = false; showSettings = true },
		)
	}
	deleteScope?.let { selected ->
		PhoneContextDeleteConfirmation(
			scope = selected,
			error = deleteError,
			onConfirm = {
				val result = access.deleteData(selected)
				feedback = result.phoneContextFeedback("Phone context deletion queued.")
				state = access.state()
				if (result.isAccepted()) {
					deleteError = null
					deleteScope = null
				} else {
					deleteError = feedback
				}
			},
			onDismiss = { deleteError = null; deleteScope = null; chooseDeleteScope = true },
		)
	}
	if (showPlaceEditor && placeDraft != null) {
		PhonePlaceDialog(
			initialDraft = requireNotNull(placeDraft),
			precision = state.effective.precision,
			actionError = placeError,
			previewCurrent = preview::currentLocation,
			onDraft = ::persistPlaceDraft,
			onSave = { place ->
				val result = access.savePlace(place)
				feedback = result.phoneContextFeedback("Named place queued for Clara.")
				state = access.state()
				if (result.isAccepted()) {
					discardPlaceDraft()
				} else {
					placeError = feedback
				}
			},
			onDismiss = ::closePlaceEditor,
			onCancel = ::discardPlaceDraft,
		)
	}
	removingPlace?.let { place ->
		AlertDialog(
			onDismissRequest = { removePlaceError = null; removingPlace = null; showSettings = true },
			title = { Text("Remove ${place.name}?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("Clara will stop using this named place. Retained arrival and departure events remain until their retention period ends or you delete location history.")
					removePlaceError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(onClick = {
					val result = access.removePlace(place.id)
					feedback = result.phoneContextFeedback("Named place removal queued.")
					state = access.state()
					if (result.isAccepted()) {
						removePlaceError = null
						removingPlace = null
						showSettings = true
					} else {
						removePlaceError = feedback
					}
				}) { Text("Remove") }
			},
			dismissButton = { TextButton(onClick = { removePlaceError = null; removingPlace = null; showSettings = true }) { Text("Cancel") } },
		)
	}
}

@Composable
internal fun PhoneContextPrimer(
	onContinue: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Location & device context") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("Clara can use only the phone context you select: current or background location, named places, activity, battery, connectivity, headset, and approved Bluetooth devices.")
				Text(
					"Every sensitive category starts off. Approximate location is reduced before it reaches storage. Collection uses Android-managed events and infrequent work instead of a permanent connection.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		},
		confirmButton = { TextButton(onClick = onContinue) { Text("Choose access") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
internal fun PhoneContextDialog(
	state: PhoneContextAccessState,
	initialDraft: PhoneContextConfiguration = state.desired,
	actionError: String? = null,
	availableBluetoothDevices: List<ApprovedBluetoothDevice>,
	previewCurrent: suspend (PhoneLocationPrecision) -> PhoneLocationPreview?,
	onSave: (PhoneContextConfiguration) -> Unit,
	onDraft: (PhoneContextConfiguration) -> Boolean = { true },
	onEditPlace: (PhonePlace) -> Unit,
	onAddPlace: () -> Unit,
	onRemovePlace: (PhonePlace) -> Unit,
	onDisable: () -> Unit,
	onDelete: () -> Unit,
	onRetry: () -> Unit,
	onDismiss: () -> Unit,
	onCancel: () -> Unit = onDismiss,
) {
	var draft by remember(initialDraft) { mutableStateOf(initialDraft) }
	var retentionMenu by remember { mutableStateOf(false) }
	var intervalMenu by remember { mutableStateOf(false) }
	var preview by remember { mutableStateOf<PhoneLocationPreview?>(null) }
	var previewing by remember { mutableStateOf(false) }
	val scope = rememberCoroutineScope()
	fun updateDraft(next: PhoneContextConfiguration) {
		if (onDraft(next)) draft = next
	}
	val bluetoothDevices =
		(availableBluetoothDevices + draft.approvedBluetoothDevices)
			.distinctBy(ApprovedBluetoothDevice::id)
			.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER, ApprovedBluetoothDevice::name))
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Location & device context") },
		text = {
			LazyColumn(
				modifier = Modifier.fillMaxWidth().heightIn(max = 560.dp).testTag("phone-context-dialog"),
				verticalArrangement = Arrangement.spacedBy(6.dp),
			) {
				item {
					Text(
						phoneContextStatus(state),
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.primary,
					)
				}
				if (state.pausedReasons.isNotEmpty()) {
					item {
						Text(
							state.pausedReasons.joinToString(" · "),
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.error,
						)
					}
				}
				state.error?.let { message ->
					item { Text(message, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
				}
				actionError?.takeUnless { it == state.error }?.let { message ->
					item { Text(message, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
				}
				item { SectionLabel("Location") }
				items(PhoneLocationMode.entries, key = PhoneLocationMode::wireName) { mode ->
					CompactRadioRow(
						label = mode.locationModeLabel(),
						detail = mode.locationModeDetail(),
						selected = draft.locationMode == mode,
						tag = "phone-context-mode-${mode.wireName}",
					) { updateDraft(draft.copy(locationMode = mode)) }
				}
				if (draft.locationMode != PhoneLocationMode.OFF) {
					item {
						Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
							Text("Precision", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
							TextButton(
								onClick = {
									updateDraft(
										draft.copy(
											precision =
												if (draft.precision == PhoneLocationPrecision.APPROXIMATE) PhoneLocationPrecision.PRECISE
												else PhoneLocationPrecision.APPROXIMATE,
										),
									)
								},
							) { Text(if (draft.precision == PhoneLocationPrecision.PRECISE) "Precise" else "Approximate") }
						}
					}
					item {
						TextButton(
							onClick = {
								previewing = true
								scope.launch {
									preview = previewCurrent(draft.precision)
									previewing = false
								}
							},
							enabled = !previewing && (state.permissions.coarseLocation || state.permissions.preciseLocation),
						) { Text(if (previewing) "Reading…" else "Preview current location") }
					}
					preview?.let { value ->
						item {
							Text(
								"${value.latitude}, ${value.longitude} · ±${value.accuracyMeters.toInt()} m · not saved",
								style = MaterialTheme.typography.bodySmall,
								color = MaterialTheme.colorScheme.onSurfaceVariant,
							)
						}
					}
				}
				item { SectionLabel("Context") }
				item {
					ContextSwitch(
						"Activity",
						"Walking, cycling, driving, and stationary transitions",
						draft.activityEnabled,
						"phone-context-activity",
					) {
						updateDraft(draft.copy(activityEnabled = it))
					}
				}
				item {
					ContextSwitch(
						"Device state",
						"Battery, charging, connectivity, and headset",
						draft.deviceStateEnabled,
						"phone-context-device-state",
					) {
						updateDraft(
							draft.copy(
								deviceStateEnabled = it,
								bluetoothEnabled = if (it) draft.bluetoothEnabled else false,
								approvedBluetoothDevices = if (it) draft.approvedBluetoothDevices else emptyList(),
							),
						)
					}
				}
				item {
					ContextSwitch(
						"Approved Bluetooth devices",
						"Only devices selected below; addresses never leave this phone",
						draft.bluetoothEnabled,
						"phone-context-bluetooth",
					) {
						updateDraft(
							draft.copy(
								deviceStateEnabled = draft.deviceStateEnabled || it,
								bluetoothEnabled = it,
								approvedBluetoothDevices = if (it) draft.approvedBluetoothDevices else emptyList(),
							),
						)
					}
				}
				if (draft.bluetoothEnabled) {
					if (bluetoothDevices.isEmpty()) {
						item { Text("No paired Bluetooth devices are available.", style = MaterialTheme.typography.bodySmall) }
					} else {
						items(bluetoothDevices, key = ApprovedBluetoothDevice::id) { device ->
							val checked = draft.approvedBluetoothDevices.any { it.id == device.id }
							Row(
								Modifier.fillMaxWidth().toggleable(checked) {
									updateDraft(
										draft.copy(
											approvedBluetoothDevices =
												if (checked) draft.approvedBluetoothDevices.filterNot { it.id == device.id }
												else draft.approvedBluetoothDevices + device,
										),
									)
								}.padding(vertical = 2.dp),
								verticalAlignment = Alignment.CenterVertically,
							) {
								Checkbox(checked, onCheckedChange = null)
								Text(device.name, modifier = Modifier.padding(start = 6.dp))
							}
						}
					}
				}
				item { SectionLabel("Storage & battery") }
				item {
					ChoiceMenuRow("Sample at most", draft.sampleIntervalMinutes.phoneContextIntervalLabel(), intervalMenu, { intervalMenu = it }) {
						listOf(15, 30, 60, 180, 360).forEach { minutes ->
							DropdownMenuItem(
								text = { Text(minutes.phoneContextIntervalLabel(long = true)) },
								onClick = { intervalMenu = false; updateDraft(draft.copy(sampleIntervalMinutes = minutes)) },
							)
						}
					}
				}
				item {
					ChoiceMenuRow("Keep history", "${draft.retentionDays} days", retentionMenu, { retentionMenu = it }) {
						listOf(1, 7, 30, 90, 365).forEach { days ->
							DropdownMenuItem(
								text = { Text("$days days") },
								onClick = { retentionMenu = false; updateDraft(draft.copy(retentionDays = days)) },
							)
						}
					}
				}
				item { SectionLabel("Named places") }
				if (state.places.isEmpty()) {
					item { Text("No places", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
				} else {
					items(state.places, key = PhonePlace::id) { place ->
						Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
							Column(Modifier.weight(1f)) {
								Text(place.name, style = MaterialTheme.typography.bodyMedium)
								Text(
									"${place.radiusMeters.toInt()} m · ${if (place.enabled) "active" else "paused"}",
									style = MaterialTheme.typography.bodySmall,
									color = MaterialTheme.colorScheme.onSurfaceVariant,
								)
							}
							TextButton(onClick = { onEditPlace(place) }) { Text("Edit") }
							TextButton(onClick = { onRemovePlace(place) }) { Text("Remove") }
						}
					}
				}
				item {
					TextButton(onClick = onAddPlace, enabled = state.effective.locationMode != PhoneLocationMode.OFF) { Text("Add place") }
				}
				if (state.effective.locationMode == PhoneLocationMode.OFF && draft.locationMode != PhoneLocationMode.OFF) {
					item { Text("Save location access before adding a place.", style = MaterialTheme.typography.bodySmall) }
				}
				item {
					Text(
						"${state.retainedObservations} retained · ${state.pendingChanges} queued · ${state.failedChanges} failed · Last sync ${state.lastSyncedAt.compactRelativeTime()}",
						style = MaterialTheme.typography.bodySmall,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
				if (state.failedChanges > 0) item { TextButton(onClick = onRetry) { Text("Retry failed changes") } }
				if (state.consented) item { TextButton(onClick = onDisable) { Text("Turn off") } }
				if (state.consented || state.retainedObservations > 0 || state.places.isNotEmpty()) {
					item { TextButton(onClick = onDelete) { Text("Delete collected data") } }
				}
			}
		},
		confirmButton = { TextButton(onClick = { onSave(draft) }) { Text("Save") } },
		dismissButton = { TextButton(onClick = onCancel) { Text("Cancel") } },
	)
}

@Composable
internal fun PhoneContextPermissionPrimer(
	step: PhoneContextPermissionStep,
	sampleIntervalMinutes: Int,
	onContinue: () -> Unit,
	onDismiss: () -> Unit,
) {
	val title: String
	val explanation: String
	val action: String
	when (step) {
		PhoneContextPermissionStep.LOCATION -> {
			title = "Allow location"
			explanation = "Android will ask whether Clara may read location. Choose approximate or precise according to the scope you selected; Clara does not widen that choice."
			action = "Continue to Android"
		}
		PhoneContextPermissionStep.BACKGROUND_LOCATION -> {
			title = "Allow background location"
			explanation = "Choose Location, then Allow all the time in Android settings. This enables named-place arrivals and departures and samples no more often than every $sampleIntervalMinutes minutes; it does not keep Clara connected."
			action = "Open Android settings"
		}
		PhoneContextPermissionStep.ACTIVITY -> {
			title = "Allow activity recognition"
			explanation = "Android can report low-power transitions such as walking, cycling, driving, and stationary. Clara does not receive motion-sensor streams."
			action = "Continue to Android"
		}
		PhoneContextPermissionStep.BLUETOOTH -> {
			title = "Allow nearby devices"
			explanation = "This lets you choose paired devices Clara may recognize as connected. Device addresses are salted on this installation and never leave the phone."
			action = "Continue to Android"
		}
	}
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text(title) },
		text = { Text(explanation) },
		confirmButton = { TextButton(onClick = onContinue) { Text(action) } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Not now") } },
	)
}

@Composable
internal fun PhonePlaceDialog(
	place: PhonePlace? = null,
	initialDraft: PhonePlaceDraft = PhonePlaceDraft.from(place),
	precision: PhoneLocationPrecision,
	actionError: String? = null,
	previewCurrent: suspend (PhoneLocationPrecision) -> PhoneLocationPreview?,
	onSave: (PhonePlace) -> Unit,
	onDraft: (PhonePlaceDraft) -> Boolean = { true },
	onDismiss: () -> Unit,
	onCancel: () -> Unit = onDismiss,
) {
	var draft by remember(initialDraft) { mutableStateOf(initialDraft) }
	var reading by remember { mutableStateOf(false) }
	var error by remember { mutableStateOf<String?>(null) }
	val scope = rememberCoroutineScope()
	fun updateDraft(next: PhonePlaceDraft) {
		if (onDraft(next)) draft = next
	}
	val candidate =
		runCatching {
			PhonePlace(
				id = draft.id,
				name = draft.nameInput.trim(),
				latitude = draft.latitudeInput.toDouble(),
				longitude = draft.longitudeInput.toDouble(),
				radiusMeters = draft.radiusInput.toDouble(),
				enabled = draft.enabled,
			)
		}.getOrNull()?.takeIf(::validPhonePlace)
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text(if (draft.isNew) "Add named place" else "Edit named place") },
		text = {
			LazyColumn(
				Modifier.fillMaxWidth().heightIn(max = 500.dp).testTag("phone-place-dialog"),
				verticalArrangement = Arrangement.spacedBy(8.dp),
			) {
				item {
					OutlinedTextField(
						draft.nameInput,
						{ updateDraft(draft.copy(nameInput = it.take(100))) },
						modifier = Modifier.testTag("phone-place-name"),
						label = { Text("Name") },
						singleLine = true,
					)
				}
				item {
					OutlinedTextField(
						draft.latitudeInput,
						{ if (it.length <= 32) updateDraft(draft.copy(latitudeInput = it)) },
						modifier = Modifier.testTag("phone-place-latitude"),
						label = { Text("Latitude") },
						singleLine = true,
						keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
					)
				}
				item {
					OutlinedTextField(
						draft.longitudeInput,
						{ if (it.length <= 32) updateDraft(draft.copy(longitudeInput = it)) },
						modifier = Modifier.testTag("phone-place-longitude"),
						label = { Text("Longitude") },
						singleLine = true,
						keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
					)
				}
				item {
					TextButton(onClick = {
						reading = true
						error = null
						scope.launch {
							val current = previewCurrent(precision)
							reading = false
							if (current == null) {
								error = "Android could not determine the current location."
							} else {
								updateDraft(
									draft.copy(
										latitudeInput = current.latitude.toString(),
										longitudeInput = current.longitude.toString(),
									),
								)
							}
						}
					}) { Text(if (reading) "Reading…" else "Use current location") }
				}
				item {
					OutlinedTextField(
						draft.radiusInput,
						{ if (it.length <= 20) updateDraft(draft.copy(radiusInput = it)) },
						modifier = Modifier.testTag("phone-place-radius"),
						label = { Text("Radius in metres") },
						singleLine = true,
						keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
					)
				}
				item { ContextSwitch("Use for arrivals and departures", null, draft.enabled) { updateDraft(draft.copy(enabled = it)) } }
				error?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
				actionError?.takeUnless { it == error }?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
				if (candidate == null && draft.nameInput.isNotBlank()) {
					item { Text("Enter valid coordinates and a radius from 50 to 10000 metres.", style = MaterialTheme.typography.bodySmall) }
				}
			}
		},
		confirmButton = { TextButton(onClick = { candidate?.let(onSave) }, enabled = candidate != null && !reading) { Text("Save") } },
		dismissButton = { TextButton(onClick = onCancel) { Text("Cancel") } },
	)
}

@Composable
internal fun PhoneContextDeleteScopeDialog(
	onChoose: (String) -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Delete phone context") },
		text = {
			Column {
				listOf(
					"location" to "Location and place events",
					"activity" to "Activity history",
					"device_state" to "Device-state history",
					"places" to "Named places",
					"all" to "Everything",
				).forEach { (scope, label) ->
					TextButton(onClick = { onChoose(scope) }, modifier = Modifier.fillMaxWidth()) { Text(label) }
				}
			}
		},
		confirmButton = {},
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
internal fun PhoneContextDeleteConfirmation(
	scope: String,
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	val target =
		when (scope) {
			"location" -> "retained location and named-place events"
			"activity" -> "retained activity history"
			"device_state" -> "retained device-state history"
			"places" -> "named places"
			else -> "all retained phone context and named places"
		}
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Delete $target?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("This deletes the selected data from this phone and Clara. It does not change Android location history, paired devices, or system settings.")
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm) { Text("Delete") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
private fun CompactRadioRow(
	label: String,
	detail: String,
	selected: Boolean,
	tag: String,
	onSelect: () -> Unit,
) {
	Row(
		Modifier.fillMaxWidth().toggleable(selected) { onSelect() }.padding(vertical = 2.dp).testTag(tag),
		verticalAlignment = Alignment.CenterVertically,
	) {
		RadioButton(selected, onClick = null)
		Column(Modifier.padding(start = 6.dp)) {
			Text(label, style = MaterialTheme.typography.bodyMedium)
			Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
	}
}

@Composable
private fun ContextSwitch(
	label: String,
	detail: String?,
	checked: Boolean,
	tag: String? = null,
	onChecked: (Boolean) -> Unit,
) {
	Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
		Column(Modifier.weight(1f)) {
			Text(label, style = MaterialTheme.typography.bodyMedium)
			detail?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
		}
		Switch(
			checked,
			onCheckedChange = onChecked,
			modifier = if (tag == null) Modifier else Modifier.testTag(tag),
		)
	}
}

@Composable
private fun ChoiceMenuRow(
	label: String,
	value: String,
	expanded: Boolean,
	onExpanded: (Boolean) -> Unit,
	menu: @Composable () -> Unit,
) {
	Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
		Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
		TextButton(onClick = { onExpanded(true) }) { Text(value) }
		DropdownMenu(expanded = expanded, onDismissRequest = { onExpanded(false) }) { menu() }
	}
}

@Composable
private fun SectionLabel(label: String) {
	Text(
		label,
		style = MaterialTheme.typography.labelLarge,
		color = MaterialTheme.colorScheme.onSurfaceVariant,
		modifier = Modifier.padding(top = 8.dp),
	)
}

private fun PhoneLocationMode.locationModeLabel(): String =
	when (this) {
		PhoneLocationMode.OFF -> "Off"
		PhoneLocationMode.ON_DEMAND -> "On demand"
		PhoneLocationMode.BACKGROUND -> "Background"
	}

private fun PhoneLocationMode.locationModeDetail(): String =
	when (this) {
		PhoneLocationMode.OFF -> "No location collection"
		PhoneLocationMode.ON_DEMAND -> "One bounded reading when you ask Clara"
		PhoneLocationMode.BACKGROUND -> "Named places, reminders, travel awareness, and periodic samples"
	}

private fun Int.phoneContextIntervalLabel(long: Boolean = false): String =
	when {
		this < 60 -> "$this ${if (long) "minutes" else "min"}"
		this == 60 -> "1 hour"
		else -> "${this / 60} hours"
	}

private fun PhoneContextChangeResult.phoneContextFeedback(success: String): String =
	when (this) {
		PhoneContextChangeResult.QUEUED, PhoneContextChangeResult.UNCHANGED -> success
		PhoneContextChangeResult.FOREGROUND_LOCATION_REQUIRED -> "Android location access is required."
		PhoneContextChangeResult.PRECISE_LOCATION_REQUIRED -> "Precise Android location access is required."
		PhoneContextChangeResult.BACKGROUND_LOCATION_REQUIRED -> "Background Android location access is required."
		PhoneContextChangeResult.ACTIVITY_PERMISSION_REQUIRED -> "Android activity-recognition access is required."
		PhoneContextChangeResult.BLUETOOTH_PERMISSION_REQUIRED -> "Android nearby-device access is required."
		PhoneContextChangeResult.INVALID -> "The phone context change could not be queued."
	}

private fun PhoneContextChangeResult.isAccepted(): Boolean =
	this == PhoneContextChangeResult.QUEUED || this == PhoneContextChangeResult.UNCHANGED

private fun validPhonePlace(place: PhonePlace): Boolean =
	place.name.isNotBlank() && place.name.length <= 100 &&
		place.latitude.isFinite() && place.latitude in -90.0..90.0 &&
		place.longitude.isFinite() && place.longitude in -180.0..180.0 &&
		place.radiusMeters.isFinite() && place.radiusMeters in 50.0..10_000.0

private fun Long?.compactRelativeTime(): String =
	this?.let {
		android.text.format.DateUtils.getRelativeTimeSpanString(
			it,
			System.currentTimeMillis(),
			android.text.format.DateUtils.MINUTE_IN_MILLIS,
		).toString()
	} ?: "never"

private fun Context.applicationSettingsIntent(): Intent =
	Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:$packageName"))
