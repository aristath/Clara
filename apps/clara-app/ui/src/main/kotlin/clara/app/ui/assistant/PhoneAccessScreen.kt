package clara.app.ui.assistant

import android.Manifest
import android.app.NotificationManager
import android.app.StatusBarManager
import android.app.role.RoleManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.drawable.Icon
import android.net.Uri
import android.provider.Settings
import android.speech.SpeechRecognizer
import android.service.voice.VoiceInteractionService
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
import androidx.compose.material3.Button
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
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
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import clara.app.ui.R
import clara.app.ui.tile.QuickPromptTileService
import clara.app.system.accessibility.AccessibilityAppPolicy
import clara.app.system.accessibility.AccessibilityPolicyState
import clara.app.system.accessibility.AccessibilityPolicyStore
import clara.app.system.accessibility.ClaraAccessibilityService
import clara.app.system.calendar.CalendarConfigurationResult
import clara.app.system.calendar.DeviceCalendar
import clara.app.system.calendar.PhoneCalendarAccess
import clara.app.system.calendar.PhoneCalendarAccessState
import clara.app.system.calendar.PhoneCalendarDraft
import clara.app.system.calendar.PhoneCalendarDraftStore
import clara.app.system.contacts.PhoneContactAccess
import clara.app.system.contacts.PhoneContactAccessState
import clara.app.system.contacts.PhoneContactCollectionMode
import clara.app.system.contacts.PhoneContactDraft
import clara.app.system.contacts.PhoneContactDraftStore
import clara.app.system.contacts.PhoneContactField
import clara.app.system.contacts.PhoneContactSyncResult
import clara.app.system.notifications.NotificationCaptureMode
import clara.app.system.notifications.NotificationCapturePreferences
import clara.app.system.notifications.PhoneNotificationAccess
import clara.app.system.notifications.PhoneNotificationPreview
import clara.app.system.notifications.PhoneNotificationStatus
import clara.app.system.security.PhoneAccessDraftEditor
import clara.app.system.security.PhoneAccessDraftSessionStore
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

private val CONTACT_PERMISSIONS = arrayOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS)

internal data class AssistantAccessState(
	val roleAvailable: Boolean,
	val roleHeld: Boolean,
	val serviceActive: Boolean = roleHeld,
	val microphoneGranted: Boolean,
	val onDeviceSpeechAvailable: Boolean = true,
	val notificationListenerGranted: Boolean = false,
	val notificationPolicyGranted: Boolean = false,
	val notificationCapture: NotificationCapturePreferences = NotificationCapturePreferences(),
	val notificationSources: List<MirrorDb.PhoneNotificationSource> = emptyList(),
	val notificationStatus: PhoneNotificationStatus = PhoneNotificationStatus(),
	val calendarAccess: PhoneCalendarAccessState =
		PhoneCalendarAccessState(
			readGranted = false,
			writeGranted = false,
			consented = false,
			calendars = emptyList(),
			selectedProviderIds = emptySet(),
		),
	val calendarData: MirrorDb.PhoneCalendarDataSummary = MirrorDb.PhoneCalendarDataSummary(),
	val contactAccess: PhoneContactAccessState =
		PhoneContactAccessState(
			readGranted = false,
			writeGranted = false,
			consented = false,
			enabled = false,
			mode = PhoneContactCollectionMode.SELECTED,
			fields = emptySet(),
			retainedContacts = 0,
			pendingChanges = 0,
			failedChanges = 0,
		),
	val accessibilityAccess: AccessibilityPolicyState =
		AccessibilityPolicyState(
			consented = false,
			serviceEnabled = false,
			revision = 0,
			allowedPackages = emptySet(),
		),
	val accessibilityApps: List<AccessibilityAppPolicy> = emptyList(),
	val accessibilityAuditEvents: Int = 0,
)

private enum class NotificationPrimerAction { GRANT, ENABLE }

internal enum class QuickSettingsTileRequest {
	ADDED,
	ALREADY_ADDED,
	NOT_ADDED,
	UNAVAILABLE,
}

internal fun quickSettingsTileRequest(result: Int): QuickSettingsTileRequest =
	when (result) {
		StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ADDED -> QuickSettingsTileRequest.ADDED
		StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ALREADY_ADDED -> QuickSettingsTileRequest.ALREADY_ADDED
		StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_NOT_ADDED -> QuickSettingsTileRequest.NOT_ADDED
		else -> QuickSettingsTileRequest.UNAVAILABLE
	}

internal fun QuickSettingsTileRequest.message(): String =
	when (this) {
		QuickSettingsTileRequest.ADDED -> "Tile added"
		QuickSettingsTileRequest.ALREADY_ADDED -> "Already in Quick Settings"
		QuickSettingsTileRequest.NOT_ADDED -> "Tile wasn’t added"
		QuickSettingsTileRequest.UNAVAILABLE -> "Quick Settings rejected the request"
	}

internal class AndroidAssistantAccess(
	context: Context,
) {
	private val appContext = context.applicationContext
	private val roles = appContext.getSystemService(RoleManager::class.java)
	private val notifications = PhoneNotificationAccess(appContext)
	private val notificationManager = appContext.getSystemService(NotificationManager::class.java)
	private val calendars = PhoneCalendarAccess(appContext)
	private val contacts = PhoneContactAccess(appContext)
	private val deviceControl = AccessibilityPolicyStore(appContext)

	fun state(): AssistantAccessState {
		val accessibilityApps = deviceControl.installedApps()
		return AssistantAccessState(
			roleAvailable = roles?.isRoleAvailable(RoleManager.ROLE_ASSISTANT) == true,
			roleHeld = roles?.isRoleHeld(RoleManager.ROLE_ASSISTANT) == true,
			serviceActive =
				VoiceInteractionService.isActiveService(
					appContext,
					ComponentName(appContext, ClaraVoiceInteractionService::class.java),
				),
			microphoneGranted =
				ContextCompat.checkSelfPermission(appContext, Manifest.permission.RECORD_AUDIO) ==
					PackageManager.PERMISSION_GRANTED,
			onDeviceSpeechAvailable = SpeechRecognizer.isOnDeviceRecognitionAvailable(appContext),
			notificationListenerGranted = notifications.listenerGranted(),
			notificationPolicyGranted = notificationManager.isNotificationPolicyAccessGranted,
			notificationCapture = notifications.capturePreferences(),
			notificationSources = notifications.sources(),
			notificationStatus = notifications.status(),
			calendarAccess = calendars.state(),
			calendarData = calendars.dataSummary(),
			contactAccess = contacts.state(),
			accessibilityAccess = deviceControl.state(),
			accessibilityApps = accessibilityApps,
			accessibilityAuditEvents = MirrorDb(appContext).use(MirrorDb::phoneAccessibilityAuditCount),
		)
	}

	fun requestRoleIntent(): Intent? =
		roles?.takeIf { it.isRoleAvailable(RoleManager.ROLE_ASSISTANT) }?.createRequestRoleIntent(RoleManager.ROLE_ASSISTANT)

	fun assistantSettingsIntent(): Intent = Intent(Settings.ACTION_VOICE_INPUT_SETTINGS)

	fun notificationSettingsIntent(): Intent = notifications.detailSettingsIntent()

	fun notificationPolicySettingsIntent(): Intent =
		Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).takeIf {
			it.resolveActivity(appContext.packageManager) != null
		} ?: Intent(Settings.ACTION_SETTINGS)

	fun applicationSettingsIntent(): Intent =
		Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${appContext.packageName}"))

	fun setNotificationCaptureEnabled(value: Boolean) = notifications.setEnabled(value)

	fun setIncludeSensitive(value: Boolean) = notifications.setIncludeSensitive(value)

	fun setIncludeOngoing(value: Boolean) = notifications.setIncludeOngoing(value)

	fun setIncludeSystem(value: Boolean) = notifications.setIncludeSystem(value)

	fun notificationPreview(): List<PhoneNotificationPreview> = notifications.preview()

	fun setRetentionDays(value: Int) = notifications.setRetentionDays(value)

	fun retryNotificationFailures(): Int = notifications.retryFailed()

	fun deleteNotificationHistory() = notifications.deleteHistory()

	fun appMode(packageName: String): NotificationCaptureMode = notifications.appMode(packageName)

	fun channelMode(source: MirrorDb.PhoneNotificationSource): NotificationCaptureMode =
		notifications.channelMode(source.packageName, source.channelId)

	fun setAppMode(packageName: String, mode: NotificationCaptureMode) = notifications.setAppMode(packageName, mode)

	fun setChannelMode(source: MirrorDb.PhoneNotificationSource, mode: NotificationCaptureMode) =
		notifications.setChannelMode(source.packageName, source.channelId, mode)

	fun configureCalendars(selectedProviderIds: Set<String>): CalendarConfigurationResult =
		calendars.configure(selectedProviderIds)

	fun reconcileCalendars(): CalendarConfigurationResult = calendars.reconcile()

	fun disableCalendars(): CalendarConfigurationResult = calendars.disable()

	fun deleteCalendarData(): CalendarConfigurationResult = calendars.deleteData()

	fun retryCalendarFailures(): Int = calendars.retryFailedChanges()

	fun configureContacts(
		mode: PhoneContactCollectionMode,
		fields: Set<PhoneContactField>,
	): PhoneContactSyncResult = contacts.configure(mode, fields)

	fun addSelectedContact(uri: Uri): PhoneContactSyncResult = contacts.addSelectedContact(uri)

	fun removeSelectedContact(contactId: String): PhoneContactSyncResult = contacts.removeSelectedContact(contactId)

	fun disableContacts(): PhoneContactSyncResult = contacts.disable()

	fun deleteContactData(): PhoneContactSyncResult = contacts.deleteData()

	fun retryContactFailures(): Int = contacts.retryFailedChanges()

	fun acceptDeviceControlPrimer() = deviceControl.acceptPrimer()

	fun deviceControlSettingsIntent(): Intent = AccessibilityPolicyStore.settingsIntent(appContext)

	fun setDeviceControlPackage(
		packageName: String,
		allowed: Boolean,
	) = deviceControl.setPackageAllowed(packageName, allowed)

	fun disableDeviceControl(): Boolean {
		if (!deviceControl.disable()) return false
		ClaraAccessibilityService.stop()
		return true
	}

	fun deleteDeviceControlHistory(): Boolean {
		val queued =
				MirrorDb(appContext).use { db ->
					db.clearPhoneAccessibilityDataAndEnqueuePurge("phone-accessibility-purge-${UUID.randomUUID()}")
				}
			if (queued) DataSyncService.INSTANCE?.nudgeWrites() ?: ClaraBackgroundSync.enqueueCatchUp(appContext)
			return queued
		}

	fun requestQuickPromptTile(onResult: (QuickSettingsTileRequest) -> Unit) {
		val statusBar = appContext.getSystemService(StatusBarManager::class.java)
		if (statusBar == null) {
			onResult(QuickSettingsTileRequest.UNAVAILABLE)
			return
		}
		runCatching {
			statusBar.requestAddTileService(
				ComponentName(appContext, QuickPromptTileService::class.java),
				appContext.getString(R.string.quick_prompt_tile_name),
				Icon.createWithResource(appContext, R.drawable.ic_shortcut_prompt),
				appContext.mainExecutor,
			) { result -> onResult(quickSettingsTileRequest(result)) }
		}.onFailure { onResult(QuickSettingsTileRequest.UNAVAILABLE) }
	}
}

@Composable
fun PhoneAccessPanel(
	onManagePhoneFolders: () -> Unit = {},
) {
	val context = LocalContext.current
	val lifecycleOwner = LocalLifecycleOwner.current
	val access = remember(context) { AndroidAssistantAccess(context) }
	val draftSession = remember(context) { PhoneAccessDraftSessionStore(context) }
	val restoredDraftSession = remember(draftSession) { draftSession.active() }
	val calendarDraftStore = remember(context) { PhoneCalendarDraftStore(context) }
	val restoredCalendarDraft = remember(calendarDraftStore) { calendarDraftStore.load() }
	val contactDraftStore = remember(context) { PhoneContactDraftStore(context) }
	val restoredContactDraft = remember(contactDraftStore) { contactDraftStore.load() }
	val coroutineScope = rememberCoroutineScope()
	var state by remember(access) { mutableStateOf(access.state()) }
	var tileRequest by remember { mutableStateOf<QuickSettingsTileRequest?>(null) }
	var showNotificationSettings by remember { mutableStateOf(false) }
	var notificationPrimerAction by remember { mutableStateOf<NotificationPrimerAction?>(null) }
	var showDeviceActionsPrimer by remember { mutableStateOf(false) }
	var showCalendarPrimer by remember { mutableStateOf(false) }
	var calendarDraft by remember { mutableStateOf(restoredCalendarDraft.getOrNull()) }
	var showCalendarPicker by rememberSaveable {
		mutableStateOf(calendarDraft != null && restoredDraftSession.getOrNull() == PhoneAccessDraftEditor.CALENDARS)
	}
	var confirmCalendarDisable by remember { mutableStateOf(false) }
	var confirmCalendarDelete by remember { mutableStateOf(false) }
	var calendarDisableError by rememberSaveable { mutableStateOf<String?>(null) }
	var calendarDeleteError by rememberSaveable { mutableStateOf<String?>(null) }
	var calendarSettingsError by rememberSaveable { mutableStateOf<String?>(null) }
	var calendarFeedback by remember {
		mutableStateOf(
			when {
				restoredCalendarDraft.isFailure || restoredDraftSession.isFailure ->
					"The unfinished calendar selection could not be restored."
				restoredDraftSession.getOrNull() == PhoneAccessDraftEditor.CALENDARS && calendarDraft == null ->
					"The active calendar draft is no longer available."
				else -> null
			},
		)
	}
	var showContactPrimer by remember { mutableStateOf(false) }
	var contactDraft by remember { mutableStateOf(restoredContactDraft.getOrNull()) }
	var showContactSettings by rememberSaveable {
		mutableStateOf(contactDraft != null && restoredDraftSession.getOrNull() == PhoneAccessDraftEditor.CONTACTS)
	}
	var confirmContactDisable by remember { mutableStateOf(false) }
	var confirmContactDelete by remember { mutableStateOf(false) }
	var contactDisableError by rememberSaveable { mutableStateOf<String?>(null) }
	var contactDeleteError by rememberSaveable { mutableStateOf<String?>(null) }
	var contactSettingsError by rememberSaveable { mutableStateOf<String?>(null) }
	var contactFeedback by remember {
		mutableStateOf(
			when {
				restoredContactDraft.isFailure || restoredDraftSession.isFailure ->
					"The unfinished contact settings could not be restored."
				restoredDraftSession.getOrNull() == PhoneAccessDraftEditor.CONTACTS && contactDraft == null ->
					"The active contact draft is no longer available."
				else -> null
			},
		)
	}
	var contactWorking by remember { mutableStateOf(false) }
	var showDeviceControlPrimer by remember { mutableStateOf(false) }
	var showDeviceControlSettings by remember { mutableStateOf(false) }
	var deviceControlPrimerError by rememberSaveable { mutableStateOf<String?>(null) }
	var deviceControlSettingsError by rememberSaveable { mutableStateOf<String?>(null) }
	var protectedDeviceControlApp by remember { mutableStateOf<AccessibilityAppPolicy?>(null) }
	var protectedDeviceControlError by rememberSaveable { mutableStateOf<String?>(null) }
	var confirmDeviceControlDisable by remember { mutableStateOf(false) }
	var deviceControlDisableError by rememberSaveable { mutableStateOf<String?>(null) }
	var confirmDeviceControlDelete by remember { mutableStateOf(false) }
	var deviceControlDeleteError by rememberSaveable { mutableStateOf<String?>(null) }
	var deviceControlFeedback by remember { mutableStateOf<String?>(null) }
	var notificationRulesVersion by remember { mutableIntStateOf(0) }

	fun persistCalendarDraft(draft: PhoneCalendarDraft): Boolean {
		val saved = calendarDraftStore.save(draft)
		if (saved) {
			calendarDraft = draft
			calendarSettingsError = null
		} else {
			calendarSettingsError = "This calendar selection could not be saved locally. Free storage and try again."
		}
		return saved
	}

	fun openCalendarSettings(draft: PhoneCalendarDraft = calendarDraft ?: PhoneCalendarDraft(state.calendarAccess.selectedProviderIds)) {
		if (persistCalendarDraft(draft) && draftSession.activate(PhoneAccessDraftEditor.CALENDARS)) {
			showCalendarPrimer = false
			showCalendarPicker = true
		} else {
			if (calendarSettingsError == null) calendarSettingsError = "The calendar editor could not be marked active. Try again."
			calendarFeedback = calendarSettingsError
		}
	}

	fun clearCalendarDraftAndSession(): Boolean {
		if (!draftSession.deactivate(PhoneAccessDraftEditor.CALENDARS)) return false
		if (calendarDraftStore.clear()) return true
		draftSession.activate(PhoneAccessDraftEditor.CALENDARS)
		return false
	}

	fun closeCalendarSettings() {
		if (draftSession.deactivate(PhoneAccessDraftEditor.CALENDARS)) {
			showCalendarPicker = false
		} else {
			calendarSettingsError = "The calendar editor state could not be closed safely. Try again."
		}
	}

	fun discardCalendarDraft() {
		if (clearCalendarDraftAndSession()) {
			calendarDraft = null
			calendarSettingsError = null
			showCalendarPicker = false
		} else {
			calendarSettingsError = "The unfinished calendar selection could not be discarded. Try again."
		}
	}

	fun contactDraftFor(
		contactState: PhoneContactAccessState,
		mode: PhoneContactCollectionMode = contactState.mode,
	): PhoneContactDraft =
		PhoneContactDraft(
			mode = mode,
			fields =
				if (!contactState.readGranted && mode == PhoneContactCollectionMode.SELECTED) {
					setOf(PhoneContactField.NAMES)
				} else {
					contactState.fields.ifEmpty { DEFAULT_CONTACT_FIELDS }
				},
		)

	fun persistContactDraft(draft: PhoneContactDraft): Boolean {
		val saved = contactDraftStore.save(draft)
		if (saved) {
			contactDraft = draft
			contactSettingsError = null
		} else {
			contactSettingsError = "This contact-access change could not be saved locally. Free storage and try again."
		}
		return saved
	}

	fun openContactSettings(draft: PhoneContactDraft = contactDraft ?: contactDraftFor(state.contactAccess)) {
		if (persistContactDraft(draft) && draftSession.activate(PhoneAccessDraftEditor.CONTACTS)) {
			showContactPrimer = false
			showContactSettings = true
		} else {
			if (contactSettingsError == null) contactSettingsError = "The contact editor could not be marked active. Try again."
			contactFeedback = contactSettingsError
		}
	}

	fun clearContactDraftAndSession(): Boolean {
		if (!draftSession.deactivate(PhoneAccessDraftEditor.CONTACTS)) return false
		if (contactDraftStore.clear()) return true
		draftSession.activate(PhoneAccessDraftEditor.CONTACTS)
		return false
	}

	fun closeContactSettings() {
		if (draftSession.deactivate(PhoneAccessDraftEditor.CONTACTS)) {
			showContactSettings = false
		} else {
			contactSettingsError = "The contact editor state could not be closed safely. Try again."
		}
	}

	fun discardContactDraft() {
		if (clearContactDraftAndSession()) {
			contactDraft = null
			contactSettingsError = null
			showContactSettings = false
		} else {
			contactSettingsError = "The unfinished contact settings could not be discarded. Try again."
		}
	}
	val roleRequest =
		rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
			state = access.state()
		}
	val microphoneRequest =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
			state = access.state()
		}
	val calendarPermissionRequest =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
			state = access.state()
			if (state.calendarAccess.readGranted) {
				showCalendarPicker = true
				if (!state.calendarAccess.writeGranted) {
					calendarFeedback = "Read access granted. Writable calendars remain read-only until write access is allowed."
				}
			} else {
				calendarFeedback = "Calendar access remains off."
				showCalendarPicker = calendarDraft != null
			}
		}
	val contactPermissionRequest =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { permissions ->
			state = access.state()
			if (state.contactAccess.readGranted && state.contactAccess.writeGranted) {
				showContactSettings = true
			} else if (permissions[Manifest.permission.READ_CONTACTS] == true) {
				contactFeedback = "Contact reading is enabled. Allow contact changes to synchronize edits from Clara."
				showContactSettings = true
			} else {
				contactFeedback = "Contact access remains off."
				showContactSettings = contactDraft != null
			}
		}
	val contactPicker =
		rememberLauncherForActivityResult(ActivityResultContracts.PickContact()) { uri ->
			if (uri == null) {
				openContactSettings(contactDraftFor(state.contactAccess))
			} else {
				contactWorking = true
				contactFeedback = "Adding contact…"
				coroutineScope.launch {
					val result = withContext(Dispatchers.IO) { access.addSelectedContact(uri) }
					contactFeedback = result.contactActionFeedback("Contact shared with Clara.")
					contactSettingsError = contactFeedback.takeUnless { result.isAccepted() }
					state = access.state()
					contactWorking = false
					openContactSettings(contactDraftFor(state.contactAccess))
				}
			}
		}

	DisposableEffect(lifecycleOwner, access) {
		val observer =
			LifecycleEventObserver { _, event ->
				if (event == Lifecycle.Event.ON_RESUME) {
					access.reconcileCalendars()
					state = access.state()
				}
			}
		lifecycleOwner.lifecycle.addObserver(observer)
		onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
	}

	PhoneAccessPanel(
		state = state,
		onRequestAssistant = {
			val intent = access.requestRoleIntent()
			if (intent != null) roleRequest.launch(intent) else context.startActivity(access.assistantSettingsIntent())
		},
		onRequestMicrophone = { microphoneRequest.launch(Manifest.permission.RECORD_AUDIO) },
		onOpenAssistantSettings = { context.startActivity(access.assistantSettingsIntent()) },
		onOpenNotificationAccess = { notificationPrimerAction = NotificationPrimerAction.GRANT },
		onEnableNotificationCapture = {
			notificationPrimerAction = NotificationPrimerAction.ENABLE
		},
		onManageNotificationCapture = { showNotificationSettings = true },
		onManageCalendars = {
			if (!state.calendarAccess.consented) {
				showCalendarPrimer = true
			} else {
				openCalendarSettings()
			}
		},
		onManageContacts = {
			if (!state.contactAccess.consented) showContactPrimer = true else openContactSettings()
		},
		onManageDeviceControl = {
			if (!state.accessibilityAccess.consented) showDeviceControlPrimer = true else showDeviceControlSettings = true
		},
		onManageDeviceActions = { showDeviceActionsPrimer = true },
		onManagePhoneFolders = onManagePhoneFolders,
		calendarFeedback = calendarFeedback,
		contactFeedback = contactFeedback,
		deviceControlFeedback = deviceControlFeedback,
		quickSettingsTileStatus = tileRequest?.message(),
		onAddQuickSettingsTile = { access.requestQuickPromptTile { tileRequest = it } },
		phoneContext = { PhoneContextAccessControl() },
		phoneHealth = { PhoneHealthAccessControl() },
	)
	if (showDeviceActionsPrimer) {
		DeviceActionsPrimer(
			dndGranted = state.notificationPolicyGranted,
			notificationListenerGranted = state.notificationListenerGranted,
			onOpenDndAccess = {
				showDeviceActionsPrimer = false
				context.startActivity(access.notificationPolicySettingsIntent())
			},
			onDismiss = { showDeviceActionsPrimer = false },
		)
	}
	if (showDeviceControlPrimer) {
		DeviceControlPrimer(
			error = deviceControlPrimerError,
			onContinue = {
				if (access.acceptDeviceControlPrimer()) {
					deviceControlPrimerError = null
					state = access.state()
					showDeviceControlPrimer = false
					showDeviceControlSettings = true
					context.startActivity(access.deviceControlSettingsIntent())
				} else {
					deviceControlPrimerError = "Device-control consent could not be saved locally. Try again."
				}
			},
			onDismiss = { deviceControlPrimerError = null; showDeviceControlPrimer = false },
		)
	}
	if (showDeviceControlSettings) {
		DeviceControlDialog(
			state = state.accessibilityAccess,
			apps = state.accessibilityApps,
			auditEvents = state.accessibilityAuditEvents,
			actionError = deviceControlSettingsError,
			onSetAllowed = { app, allowed ->
				if (allowed && app.protectedReason != null) {
					protectedDeviceControlError = null
					protectedDeviceControlApp = app
				} else {
					if (access.setDeviceControlPackage(app.packageName, allowed)) {
						deviceControlSettingsError = null
						state = access.state()
					} else {
						deviceControlSettingsError = "The app allowlist could not be saved locally. Try again."
					}
				}
			},
			onOpenAndroidSettings = { context.startActivity(access.deviceControlSettingsIntent()) },
			onOpenAppSettings = { context.startActivity(access.applicationSettingsIntent()) },
			onDisable = { deviceControlDisableError = null; showDeviceControlSettings = false; confirmDeviceControlDisable = true },
			onDelete = {
				deviceControlDeleteError = null
				showDeviceControlSettings = false
				confirmDeviceControlDelete = true
			},
			onDismiss = { showDeviceControlSettings = false },
		)
	}
	protectedDeviceControlApp?.let { app ->
		ProtectedDeviceControlConfirmation(
			app = app,
			error = protectedDeviceControlError,
			onConfirm = {
				if (access.setDeviceControlPackage(app.packageName, true)) {
					protectedDeviceControlError = null
					deviceControlSettingsError = null
					state = access.state()
					protectedDeviceControlApp = null
				} else {
					protectedDeviceControlError = "The app allowlist could not be saved locally. Try again."
				}
			},
			onDismiss = { protectedDeviceControlError = null; protectedDeviceControlApp = null },
		)
	}
	if (confirmDeviceControlDisable) {
		DeviceControlDisableConfirmation(
			error = deviceControlDisableError,
			onConfirm = {
				if (access.disableDeviceControl()) {
					deviceControlDisableError = null
					state = access.state()
					deviceControlFeedback = "Clara device control is off. Android may still show the service as enabled until you turn it off there."
					confirmDeviceControlDisable = false
				} else {
					deviceControlDisableError = "Device-control authority could not be saved locally. Try again."
				}
			},
			onDismiss = { deviceControlDisableError = null; confirmDeviceControlDisable = false; showDeviceControlSettings = true },
		)
	}
	if (confirmDeviceControlDelete) {
		DeviceControlDeleteConfirmation(
			auditEvents = state.accessibilityAuditEvents,
			error = deviceControlDeleteError,
			onConfirm = {
				if (access.deleteDeviceControlHistory()) {
					deviceControlDeleteError = null
					deviceControlFeedback = "Device-control history deletion queued for this phone and Clara."
					state = access.state()
					confirmDeviceControlDelete = false
				} else {
					deviceControlDeleteError = "Device-control history could not be queued for deletion. Try again."
				}
			},
			onDismiss = {
				deviceControlDeleteError = null
				confirmDeviceControlDelete = false
				showDeviceControlSettings = true
			},
		)
	}
	if (showContactPrimer) {
		ContactAccessPrimer(
			onSelected = {
				openContactSettings(contactDraftFor(state.contactAccess, PhoneContactCollectionMode.SELECTED))
			},
			onAll = {
				val draft = contactDraftFor(state.contactAccess, PhoneContactCollectionMode.ALL)
				if (persistContactDraft(draft) && draftSession.activate(PhoneAccessDraftEditor.CONTACTS)) {
					showContactPrimer = false
					contactPermissionRequest.launch(CONTACT_PERMISSIONS)
				} else {
					if (contactSettingsError == null) contactSettingsError = "The contact editor could not be marked active. Try again."
					contactFeedback = contactSettingsError
				}
			},
			onDismiss = { showContactPrimer = false },
		)
	}
	if (showContactSettings) {
		ContactAccessDialog(
			state = state.contactAccess,
			initialDraft = contactDraft ?: contactDraftFor(state.contactAccess),
			busy = contactWorking,
			actionError = contactSettingsError,
			onDraft = ::persistContactDraft,
			onSave = { mode, fields ->
				contactWorking = true
				contactFeedback = "Updating contacts…"
				coroutineScope.launch {
					val result = withContext(Dispatchers.IO) { access.configureContacts(mode, fields) }
					contactFeedback = result.contactActionFeedback("Contact access updated.")
					state = access.state()
					contactWorking = false
					if (result.isAccepted()) {
						if (clearContactDraftAndSession()) {
							contactDraft = null
							contactSettingsError = null
						} else {
							contactSettingsError = "Contact access was saved, but its local draft could not be cleared. Try cancelling again."
							showContactSettings = true
						}
					} else {
						contactSettingsError = contactFeedback
					}
					if (
						result.isAccepted() && contactDraft == null &&
						mode == PhoneContactCollectionMode.SELECTED && state.contactAccess.selectedContacts.isEmpty()
					) {
						showContactSettings = false
						contactPicker.launch(null)
					}
				}
			},
			onAdd = { fields ->
				contactWorking = true
				contactFeedback = "Saving contact scope…"
				coroutineScope.launch {
					val result = withContext(Dispatchers.IO) { access.configureContacts(PhoneContactCollectionMode.SELECTED, fields) }
					contactFeedback = result.contactActionFeedback("Contact scope saved.")
					state = access.state()
					contactWorking = false
					if (result.isAccepted()) {
						if (clearContactDraftAndSession()) {
							contactDraft = null
							contactSettingsError = null
							showContactSettings = false
							contactPicker.launch(null)
						} else {
							contactSettingsError = "Contact scope was saved, but its local draft could not be cleared. Try cancelling again."
						}
					} else {
						contactSettingsError = contactFeedback
					}
				}
			},
			onRemove = { contactId ->
				contactWorking = true
				coroutineScope.launch {
					val result = withContext(Dispatchers.IO) { access.removeSelectedContact(contactId) }
					contactFeedback = result.contactActionFeedback("Contact removed from Clara's selection.")
					contactSettingsError = contactFeedback.takeUnless { result.isAccepted() }
					state = access.state()
					contactWorking = false
				}
			},
			onDisable = {
				contactDisableError = null
				showContactSettings = false
				confirmContactDisable = true
			},
			onDelete = {
				contactDeleteError = null
				showContactSettings = false
				confirmContactDelete = true
			},
			onRetry = {
				coroutineScope.launch {
					val retried = withContext(Dispatchers.IO) { access.retryContactFailures() }
					contactFeedback = if (retried == 1) "Retry queued." else "$retried retries queued."
					state = access.state()
				}
			},
			onOpenAndroidSettings = {
				showContactSettings = false
				context.startActivity(access.applicationSettingsIntent())
			},
			onRequestReadPermission = { contactPermissionRequest.launch(CONTACT_PERMISSIONS) },
			onDismiss = ::closeContactSettings,
			onCancel = ::discardContactDraft,
		)
	}
	if (confirmContactDisable) {
		ContactDisableConfirmation(
			busy = contactWorking,
			error = contactDisableError,
			onConfirm = {
				contactWorking = true
				coroutineScope.launch {
					val result = withContext(Dispatchers.IO) { access.disableContacts() }
					contactFeedback = result.contactActionFeedback("Contact access turned off.")
					state = access.state()
					contactWorking = false
					if (result.isAccepted()) {
						if (clearContactDraftAndSession()) {
							contactDraft = null
							contactDisableError = null
							confirmContactDisable = false
						} else {
							contactDisableError = "Contact access was turned off, but its local draft could not be cleared."
							contactFeedback = contactDisableError
							confirmContactDisable = false
							showContactSettings = true
						}
					} else {
						contactDisableError = contactFeedback
					}
				}
			},
			onDismiss = {
				contactDisableError = null
				confirmContactDisable = false
				showContactSettings = true
			},
		)
	}
	if (confirmContactDelete) {
		ContactDeleteConfirmation(
			retained = state.contactAccess.retainedContacts,
			busy = contactWorking,
			error = contactDeleteError,
			onConfirm = {
				contactWorking = true
				coroutineScope.launch {
					val result = withContext(Dispatchers.IO) { access.deleteContactData() }
					contactFeedback = result.contactActionFeedback("Android contact data deletion queued.")
					state = access.state()
					contactWorking = false
					if (result.isAccepted()) {
						contactDeleteError = null
						confirmContactDelete = false
					} else {
						contactDeleteError = contactFeedback
					}
				}
			},
			onDismiss = {
				contactDeleteError = null
				confirmContactDelete = false
				showContactSettings = true
			},
		)
	}
	if (showCalendarPrimer) {
		CalendarLinkagePrimer(
			onContinue = {
				val draft = PhoneCalendarDraft(state.calendarAccess.selectedProviderIds)
				if (persistCalendarDraft(draft) && draftSession.activate(PhoneAccessDraftEditor.CALENDARS)) {
					showCalendarPrimer = false
					if (state.calendarAccess.readGranted) {
						showCalendarPicker = true
					} else {
						calendarPermissionRequest.launch(
							arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR),
						)
					}
				} else {
					if (calendarSettingsError == null) calendarSettingsError = "The calendar editor could not be marked active. Try again."
					calendarFeedback = calendarSettingsError
				}
			},
			onDismiss = { showCalendarPrimer = false },
		)
	}
	if (showCalendarPicker) {
		CalendarLinkageDialog(
			state = state.calendarAccess,
			initialDraft = calendarDraft ?: PhoneCalendarDraft(state.calendarAccess.selectedProviderIds),
			data = state.calendarData,
			actionError = calendarSettingsError,
			onDraft = ::persistCalendarDraft,
			onSave = { selected ->
				val result = access.configureCalendars(selected)
				calendarFeedback =
					when (result) {
						CalendarConfigurationResult.QUEUED -> "Calendar selection queued for Clara."
						CalendarConfigurationResult.UNCHANGED -> "Calendar selection is up to date."
						CalendarConfigurationResult.PERMISSION_REQUIRED -> "Calendar access was revoked before saving."
						CalendarConfigurationResult.PROVIDER_UNAVAILABLE -> "Android's calendar provider is unavailable."
					}
				state = access.state()
				if (result.isAccepted()) {
					if (clearCalendarDraftAndSession()) {
						calendarDraft = null
						calendarSettingsError = null
						showCalendarPicker = false
					} else {
						calendarSettingsError = "Calendar selection was saved, but its local draft could not be cleared. Try cancelling again."
						showCalendarPicker = true
					}
				} else {
					calendarSettingsError = calendarFeedback
				}
			},
			onDisable = {
				calendarDisableError = null
				showCalendarPicker = false
				confirmCalendarDisable = true
			},
			onDelete = {
				calendarDeleteError = null
				showCalendarPicker = false
				confirmCalendarDelete = true
			},
			onRetry = {
				val retried = access.retryCalendarFailures()
				calendarFeedback = if (retried == 1) "Retry queued." else "$retried retries queued."
				state = access.state()
			},
			onOpenAndroidSettings = {
				showCalendarPicker = false
				context.startActivity(access.applicationSettingsIntent())
			},
			onDismiss = ::closeCalendarSettings,
			onCancel = ::discardCalendarDraft,
		)
	}
	if (confirmCalendarDisable) {
		CalendarLinkageDisableConfirmation(
			error = calendarDisableError,
			onConfirm = {
				val result = access.disableCalendars()
				calendarFeedback = result.calendarActionFeedback("Calendar linkage turned off.")
				state = access.state()
				if (result.isAccepted()) {
					if (clearCalendarDraftAndSession()) {
						calendarDraft = null
						calendarDisableError = null
						confirmCalendarDisable = false
					} else {
						calendarDisableError = "Calendar linkage was turned off, but its local draft could not be cleared."
						calendarFeedback = calendarDisableError
						confirmCalendarDisable = false
						showCalendarPicker = true
					}
				} else {
					calendarDisableError = calendarFeedback
				}
			},
			onDismiss = {
				calendarDisableError = null
				confirmCalendarDisable = false
				showCalendarPicker = true
			},
		)
	}
	if (confirmCalendarDelete) {
		CalendarDataDeleteConfirmation(
			data = state.calendarData,
			error = calendarDeleteError,
			onConfirm = {
				val result = access.deleteCalendarData()
				calendarFeedback = result.calendarActionFeedback("Android calendar data deletion queued.")
				state = access.state()
				if (result.isAccepted()) {
					calendarDeleteError = null
					confirmCalendarDelete = false
				} else {
					calendarDeleteError = calendarFeedback
				}
			},
			onDismiss = {
				calendarDeleteError = null
				confirmCalendarDelete = false
				showCalendarPicker = true
			},
		)
	}
	notificationPrimerAction?.let { action ->
		NotificationAwarenessPrimer(
			preview = if (state.notificationListenerGranted) access.notificationPreview() else emptyList(),
			retentionDays = state.notificationCapture.retentionDays,
			confirmLabel = if (action == NotificationPrimerAction.GRANT) "Continue to Android" else "Enable awareness",
			onEnable = {
				notificationPrimerAction = null
				if (action == NotificationPrimerAction.GRANT) {
					context.startActivity(access.notificationSettingsIntent())
				} else {
					access.setNotificationCaptureEnabled(true)
					state = access.state()
				}
			},
			onDismiss = { notificationPrimerAction = null },
		)
	}
	if (showNotificationSettings) {
		NotificationAwarenessDialog(
			preferences = state.notificationCapture,
			status = state.notificationStatus,
			sources = state.notificationSources,
			rulesVersion = notificationRulesVersion,
			appMode = access::appMode,
			channelMode = access::channelMode,
			onEnabled = { value -> access.setNotificationCaptureEnabled(value).also { saved -> if (saved) state = access.state() } },
			onSensitive = { value -> access.setIncludeSensitive(value).also { saved -> if (saved) state = access.state() } },
			onOngoing = { value -> access.setIncludeOngoing(value).also { saved -> if (saved) state = access.state() } },
			onSystem = { value -> access.setIncludeSystem(value).also { saved -> if (saved) state = access.state() } },
			onRetentionDays = {
				access.setRetentionDays(it).also { queued -> if (queued) state = access.state() }
			},
			onRetry = { access.retryNotificationFailures(); state = access.state() },
			onDelete = {
				access.deleteNotificationHistory().also { queued -> if (queued) state = access.state() }
			},
			onAppMode = { packageName, mode ->
				access.setAppMode(packageName, mode).also { saved -> if (saved) notificationRulesVersion += 1 }
			},
			onChannelMode = { source, mode ->
				access.setChannelMode(source, mode).also { saved -> if (saved) notificationRulesVersion += 1 }
			},
			onDismiss = { showNotificationSettings = false },
		)
	}
}

@Composable
internal fun NotificationAwarenessPrimer(
	preview: List<PhoneNotificationPreview>,
	retentionDays: Int,
	confirmLabel: String = "Enable awareness",
	onEnable: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Notification awareness") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
				Text("Clara can remember visible notifications, connect them to your work, and help you act on them.")
				Text(
					"Sensitive messages and calls stay off unless you explicitly include them. Clara's own notifications, group summaries, ongoing items, and Android system noise are ignored by default.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
				Text("History is encrypted on this phone and retained for $retentionDays days on the phone and Clara.")
				if (preview.isEmpty()) {
					Text("No notifications match the safe default scope right now.", style = MaterialTheme.typography.bodySmall)
				} else {
					Text("What Clara would currently see", style = MaterialTheme.typography.titleSmall)
					preview.forEach { item ->
						Column {
							Text(item.appName, style = MaterialTheme.typography.labelMedium)
							item.title?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
							item.text?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
						}
					}
				}
			}
		},
		confirmButton = { TextButton(onClick = onEnable) { Text(confirmLabel) } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
internal fun DeviceActionsPrimer(
	dndGranted: Boolean,
	notificationListenerGranted: Boolean,
	onOpenDndAccess: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Device actions") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
				Text("Clara can request alarms, timers, flashlight, volume, media controls, and Do Not Disturb through Android's public system APIs.")
				Text(
					"Every request shows its exact effect on this phone and waits for your local confirmation. There is no silent device-control mode.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
				Text(
					if (notificationListenerGranted) {
						"Media-session access is available through your existing Notification awareness grant."
					} else {
						"Media controls remain unavailable until you enable Notification awareness."
					},
				)
				Text(
					if (dndGranted) {
						"Do Not Disturb access is on. On current Android versions, Clara changes only its own DND rule."
					} else {
						"Do Not Disturb is optional and currently off. Android requires a separate special-access grant."
					},
				)
			}
		},
		confirmButton = {
			TextButton(onClick = onOpenDndAccess) { Text(if (dndGranted) "Manage DND access" else "Enable DND access") }
		},
		dismissButton = { TextButton(onClick = onDismiss) { Text("Done") } },
	)
}

@Composable
internal fun PhoneAccessPanel(
	state: AssistantAccessState,
	onRequestAssistant: () -> Unit,
	onRequestMicrophone: () -> Unit,
	onOpenAssistantSettings: () -> Unit,
	onOpenNotificationAccess: () -> Unit = {},
	onEnableNotificationCapture: () -> Unit = {},
	onManageNotificationCapture: () -> Unit = {},
	onManageCalendars: () -> Unit = {},
	onManageContacts: () -> Unit = {},
	onManageDeviceControl: () -> Unit = {},
	onManageDeviceActions: () -> Unit = {},
	onManagePhoneFolders: () -> Unit = {},
	calendarFeedback: String? = null,
	contactFeedback: String? = null,
	deviceControlFeedback: String? = null,
	quickSettingsTileStatus: String? = null,
	onAddQuickSettingsTile: () -> Unit,
	phoneContext: @Composable () -> Unit = {},
	phoneHealth: @Composable () -> Unit = {},
) {
	Column(
		modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
		verticalArrangement = Arrangement.spacedBy(16.dp),
	) {
		Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
			Text("Phone access", style = MaterialTheme.typography.titleLarge)
			Text(
				"Android access extends the same Clara you use in chat. Each capability remains optional and revocable.",
				style = MaterialTheme.typography.bodyMedium,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
		}
		AccessRow(
			title = "Default assistant",
			status =
				when {
					!state.roleAvailable -> "Not supported by this device"
					state.roleHeld && state.serviceActive -> "Clara is the default"
					state.roleHeld -> "Selected; Android has not activated Clara"
					else -> "Another assistant is selected"
				},
		) {
			when {
				state.roleHeld -> OutlinedButton(onClick = onOpenAssistantSettings) { Text("Change") }
				state.roleAvailable -> Button(onClick = onRequestAssistant) { Text("Choose Clara") }
			}
		}
		AccessRow(
			title = "Voice input",
			status =
				when {
					!state.onDeviceSpeechAvailable -> "On-device speech recognition is unavailable; text remains available"
					state.microphoneGranted -> "Microphone allowed"
					else -> "Microphone off; text remains available"
				},
		) {
			if (state.onDeviceSpeechAvailable && !state.microphoneGranted) {
				OutlinedButton(onClick = onRequestMicrophone) { Text("Allow microphone") }
			}
		}
		AccessRow(
			title = "Device control",
			status = deviceControlStatus(state.accessibilityAccess),
		) {
			OutlinedButton(onClick = onManageDeviceControl) {
				Text(if (state.accessibilityAccess.consented) "Manage" else "Set up")
			}
		}
		deviceControlFeedback?.let {
			Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		AccessRow(
			title = "Device actions",
			status =
				if (state.notificationPolicyGranted) {
					"Flashlight, volume, media, and Do Not Disturb available"
				} else {
					"Flashlight, volume, and media available · Do Not Disturb access off"
				},
		) {
			OutlinedButton(onClick = onManageDeviceActions) { Text("Details") }
		}
		AccessRow(
			title = "Quick prompt tile",
			status = quickSettingsTileStatus ?: "Open Clara from Quick Settings",
		) {
			OutlinedButton(onClick = onAddQuickSettingsTile) { Text("Add tile") }
		}
		AccessRow(
			title = "Notification awareness",
			status =
				when {
					!state.notificationListenerGranted -> "Off; Android access not granted"
					!state.notificationCapture.enabled -> "Access granted; capture remains off"
					else -> "On; sensitive, ongoing, and system sources follow your rules"
				},
		) {
			when {
				!state.notificationListenerGranted -> OutlinedButton(onClick = onOpenNotificationAccess) { Text("Grant access") }
				!state.notificationCapture.enabled -> Button(onClick = onEnableNotificationCapture) { Text("Turn on") }
				else -> OutlinedButton(onClick = onManageNotificationCapture) { Text("Manage") }
			}
		}
		AccessRow(
			title = "Contacts",
			status = contactAccessStatus(state.contactAccess),
		) {
			OutlinedButton(onClick = onManageContacts) {
				Text(if (state.contactAccess.consented) "Manage" else "Set up")
			}
		}
		contactFeedback?.let {
			Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		AccessRow(
			title = "Calendar linkage",
			status = calendarAccessStatus(state.calendarAccess),
		) {
			OutlinedButton(onClick = onManageCalendars) {
				Text(if (state.calendarAccess.consented) "Manage" else "Choose calendars")
			}
		}
		calendarFeedback?.let {
			Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		AccessRow(
			title = "Phone folders",
			status = "Use only the folders you choose in Android",
		) {
			OutlinedButton(onClick = onManagePhoneFolders) { Text("Open") }
		}
		phoneContext()
		phoneHealth()
		Text(
			"When invoked, Clara can receive the visible assist context Android provides. Password fields, blocked views, secure screens, and denied content are never bypassed.",
			style = MaterialTheme.typography.bodySmall,
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
	}
}

internal fun deviceControlStatus(state: AccessibilityPolicyState): String =
	when {
		!state.consented && state.serviceEnabled -> "Android service enabled; Clara control remains off"
		!state.consented -> "Off"
		!state.serviceEnabled -> "Paused; Android accessibility service is off"
		state.allowedPackages.isEmpty() -> "On; no apps allowed"
		state.allowedPackages.size == 1 -> "On for 1 app"
		else -> "On for ${state.allowedPackages.size} apps"
	}

internal fun contactAccessStatus(state: PhoneContactAccessState): String {
	if (state.mode == PhoneContactCollectionMode.ALL && !state.readGranted) {
		return if (state.consented) "Paused; Android contact access was revoked" else "Off; Android contact access not granted"
	}
	state.error?.let { return it }
	if (!state.enabled) return if (state.consented) "Off; access disabled" else "Off"
	if (!state.writeGranted) return "Read only; Android contact changes are paused"
	return when (state.mode) {
		PhoneContactCollectionMode.ALL -> "All contacts · ${state.retainedContacts} synchronized"
		PhoneContactCollectionMode.SELECTED -> "${state.selectedContacts.size} selected"
	}
}

internal fun calendarAccessStatus(state: PhoneCalendarAccessState): String {
	if (!state.readGranted) {
		return if (state.consented) "Paused; Android calendar access was revoked" else "Off; Android calendar access not granted"
	}
	state.error?.let { return it }
	if (!state.consented) return if (state.selectedProviderIds.isEmpty()) "Off; no calendars selected" else "Off; linkage disabled"
	val selected = state.calendars.filter { it.providerCalendarId in state.selectedProviderIds }
	if (selected.isEmpty()) return "No calendars selected"
	val writable = selected.count(DeviceCalendar::writable)
	return "${selected.size} selected · $writable writable"
}

@Composable
internal fun DeviceControlPrimer(
	error: String? = null,
	onContinue: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Let Clara operate apps") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
				Text("Device control lets Clara complete a workflow you requested when an app has no suitable public API.")
				Text(
					"You choose the apps. Every workflow is reviewed first, stays visibly active, stops if the screen changes, and can be stopped immediately. Password fields and Android security boundaries are never bypassed.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
				Text(
					"For a directly installed APK, Android may first require Clara's App info → Allow restricted settings.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onContinue) { Text("Continue to Android") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
internal fun DeviceControlDialog(
	state: AccessibilityPolicyState,
	apps: List<AccessibilityAppPolicy>,
	auditEvents: Int,
	actionError: String? = null,
	onSetAllowed: (AccessibilityAppPolicy, Boolean) -> Unit,
	onOpenAndroidSettings: () -> Unit,
	onOpenAppSettings: () -> Unit,
	onDisable: () -> Unit,
	onDelete: () -> Unit,
	onDismiss: () -> Unit,
) {
	var query by remember { mutableStateOf("") }
	val filtered =
		apps.filter { app ->
			query.isBlank() || app.label.contains(query, ignoreCase = true) || app.packageName.contains(query, ignoreCase = true)
		}
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Apps Clara can operate") },
		text = {
			LazyColumn(Modifier.fillMaxWidth().heightIn(max = 560.dp)) {
				item {
					Column(Modifier.padding(bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
						actionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
						Text(deviceControlStatus(state), style = MaterialTheme.typography.bodyMedium)
						Text(
							"$auditEvents audit event${if (auditEvents == 1) "" else "s"} retained · ${state.allowedPackages.size} app${if (state.allowedPackages.size == 1) "" else "s"} allowed",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
						if (!state.serviceEnabled) {
							Text("Android's accessibility service is off. Clara cannot run workflows until it is enabled.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
							Text("If Android labels it restricted, use Clara's App info → Allow restricted settings, then return here.", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
						}
						TextButton(onClick = onOpenAndroidSettings) { Text("Open Android accessibility settings") }
						if (!state.serviceEnabled) TextButton(onClick = onOpenAppSettings) { Text("Open Clara app info") }
					}
				}
				item {
					OutlinedTextField(
						value = query,
						onValueChange = { query = it.take(100) },
						modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp),
						label = { Text("Search apps") },
						singleLine = true,
					)
				}
				if (filtered.isEmpty()) {
					item { Text("No installed apps match.", modifier = Modifier.padding(vertical = 12.dp)) }
				}
				items(filtered, key = AccessibilityAppPolicy::packageName) { app ->
					Row(
						Modifier.fillMaxWidth().toggleable(app.allowed) { onSetAllowed(app, !app.allowed) }.padding(vertical = 7.dp),
						verticalAlignment = Alignment.CenterVertically,
						horizontalArrangement = Arrangement.spacedBy(12.dp),
					) {
						Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
							Text(app.label, style = MaterialTheme.typography.bodyLarge)
							app.protectedReason?.let {
								Text("$it · extra confirmation required", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.tertiary)
							}
						}
						Switch(checked = app.allowed, onCheckedChange = null)
					}
					HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
				}
				item {
					Column(Modifier.padding(top = 10.dp)) {
						TextButton(onClick = onDisable) { Text("Turn off Clara device control") }
						TextButton(onClick = onDelete, enabled = auditEvents > 0) { Text("Delete device-control history") }
					}
				}
			}
		},
		confirmButton = { TextButton(onClick = onDismiss) { Text("Done") } },
	)
}

@Composable
internal fun ProtectedDeviceControlConfirmation(
	app: AccessibilityAppPolicy,
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Allow ${app.label}?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("${app.protectedReason ?: "Sensitive app"}. Clara will still require review for every workflow and biometric confirmation for sensitive actions. Android permissions and app authentication remain unchanged.")
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm) { Text("Allow deliberately") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Keep excluded") } },
	)
}

@Composable
internal fun DeviceControlDisableConfirmation(
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Turn off Clara device control?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("Clara will stop operating apps and forget the app allowlist. Existing audit history remains until you delete it. Android may keep the accessibility service enabled until you turn it off in Android settings.")
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm) { Text("Turn off") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Keep on") } },
	)
}

@Composable
internal fun DeviceControlDeleteConfirmation(
	auditEvents: Int,
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Delete device-control history?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("This deletes $auditEvents local audit event${if (auditEvents == 1) "" else "s"} and asks Clara Core to delete its copy. It does not change any app or Android setting.")
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm) { Text("Delete on phone and Clara") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
internal fun ContactAccessPrimer(
	onSelected: () -> Unit,
	onAll: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Share contacts with Clara") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
				Text("Start with contacts you choose, or allow Clara to resolve people across your address book.")
				Text(
					"You choose the fields. Provider identifiers stay inside Clara's app-private storage; Clara's server receives opaque IDs and only the approved content. Disabling pauses synchronization. Deletion is separate.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
				OutlinedButton(onClick = onAll) { Text("Use all contacts") }
			}
		},
		confirmButton = { TextButton(onClick = onSelected) { Text("Choose contacts") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
internal fun ContactAccessDialog(
	state: PhoneContactAccessState,
	initialDraft: PhoneContactDraft =
		PhoneContactDraft(
			state.mode,
			if (!state.readGranted && state.mode == PhoneContactCollectionMode.SELECTED) {
				setOf(PhoneContactField.NAMES)
			} else {
				state.fields.ifEmpty { DEFAULT_CONTACT_FIELDS }
			},
		),
	busy: Boolean = false,
	actionError: String? = null,
	onSave: (PhoneContactCollectionMode, Set<PhoneContactField>) -> Unit,
	onDraft: (PhoneContactDraft) -> Boolean = { true },
	onAdd: (Set<PhoneContactField>) -> Unit = {},
	onRemove: (String) -> Unit = {},
	onDisable: () -> Unit = {},
	onDelete: () -> Unit = {},
	onRetry: () -> Unit = {},
	onOpenAndroidSettings: () -> Unit = {},
	onRequestReadPermission: () -> Unit = {},
	onDismiss: () -> Unit,
	onCancel: () -> Unit = onDismiss,
) {
	var draft by remember(initialDraft) { mutableStateOf(initialDraft) }
	fun updateDraft(next: PhoneContactDraft) {
		if (onDraft(next)) draft = next
	}
	val mode = draft.mode
	val fields = draft.fields
	val delegatedPicker = mode == PhoneContactCollectionMode.SELECTED && !state.readGranted
	val approvedFields = if (delegatedPicker) setOf(PhoneContactField.NAMES) else fields
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Contacts Clara can use") },
		text = {
			LazyColumn(Modifier.fillMaxWidth().heightIn(max = 520.dp)) {
				item {
					Column(Modifier.padding(bottom = 8.dp)) {
						Text("${state.retainedContacts} retained · ${state.pendingChanges} queued · ${state.failedChanges} failed")
						Text(
							"Last collected ${state.lastCollectedAt.relativeTime()} · Last synced ${state.lastSyncedAt.relativeTime()}",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
					}
				}
				actionError?.takeUnless { it == state.error }?.let { message ->
					item { Text(message, color = MaterialTheme.colorScheme.error) }
				}
				state.error?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
				if (!state.readGranted && mode == PhoneContactCollectionMode.ALL) {
					item {
						Text(
							"Android contact permission is required for automatic address-book synchronization. Clara's server copy remains available while access is paused.",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
					}
					item { TextButton(onClick = onRequestReadPermission) { Text("Allow contact access") } }
					item { TextButton(onClick = onOpenAndroidSettings) { Text("Open Android settings") } }
				} else if (!state.writeGranted) {
					item {
						Text(
							"Contact changes from Clara are paused until Android allows contact writing.",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
					}
					item { TextButton(onClick = onRequestReadPermission) { Text("Allow contact changes") } }
					item { TextButton(onClick = onOpenAndroidSettings) { Text("Open Android settings") } }
				}
				if (delegatedPicker) {
					item {
						Text(
							"Android's picker can share a chosen contact's basic identity without broad address-book permission. Allow contact access only if you want Clara to synchronize selected phone numbers, email, organization, birthdays, photos, or relationship labels.",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
					}
					if (state.writeGranted) {
						item { TextButton(onClick = onRequestReadPermission) { Text("Allow richer selected fields") } }
					}
				}
				item { Text("Access", style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 6.dp)) }
				items(PhoneContactCollectionMode.entries) { option ->
					val selected = mode == option
					Row(
						Modifier.fillMaxWidth().toggleable(selected) { updateDraft(draft.copy(mode = option)) }.padding(vertical = 4.dp),
						verticalAlignment = Alignment.CenterVertically,
					) {
						RadioButton(selected = selected, onClick = null)
						Column(Modifier.padding(start = 8.dp)) {
							Text(if (option == PhoneContactCollectionMode.SELECTED) "Selected contacts" else "All contacts")
							Text(
								if (option == PhoneContactCollectionMode.SELECTED) "Only people you choose in Android" else "Keep Clara's people resolution current automatically",
								style = MaterialTheme.typography.bodySmall,
								color = MaterialTheme.colorScheme.onSurfaceVariant,
							)
						}
					}
				}
				item { Text("Fields", style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 8.dp)) }
				items(PhoneContactField.entries) { field ->
					val fieldEnabled = !delegatedPicker || field == PhoneContactField.NAMES
					SettingSwitch(contactFieldLabel(field), field in approvedFields, enabled = fieldEnabled) { enabled ->
						updateDraft(draft.copy(fields = if (enabled) fields + field else fields - field))
					}
				}
				if (mode == PhoneContactCollectionMode.SELECTED) {
					item { OutlinedButton(onClick = { onAdd(fields) }, enabled = !busy) { Text("Add contact") } }
					items(state.selectedContacts, key = { it.contactId }) { contact ->
						Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
							Text(contact.displayName, modifier = Modifier.weight(1f))
							TextButton(onClick = { onRemove(contact.contactId) }, enabled = !busy) { Text("Remove") }
						}
					}
				}
				if (state.failedChanges > 0) item { TextButton(onClick = onRetry) { Text("Retry failed contact changes") } }
				if (state.enabled) item { TextButton(onClick = onDisable) { Text("Turn off contact access") } }
				if (state.consented || state.retainedContacts > 0) {
					item { TextButton(onClick = onDelete) { Text("Delete Android contact data from Clara") } }
				}
			}
		},
		confirmButton = {
			TextButton(
				onClick = { onSave(mode, approvedFields) },
				enabled = (mode == PhoneContactCollectionMode.SELECTED || state.readGranted) && !busy,
			) { Text(if (busy) "Working…" else "Save") }
		},
		dismissButton = { TextButton(onClick = onCancel) { Text("Cancel") } },
	)
}

@Composable
internal fun ContactDisableConfirmation(
	busy: Boolean = false,
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = { if (!busy) onDismiss() },
		title = { Text("Turn off contact access?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("Clara will stop synchronizing Android contacts. The server copy and phone-side provider mappings remain so access can resume without losing identity. No Android contacts are changed.")
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm, enabled = !busy) { Text(if (busy) "Working…" else "Turn off") } },
		dismissButton = { TextButton(onClick = onDismiss, enabled = !busy) { Text("Keep on") } },
	)
}

@Composable
internal fun ContactDeleteConfirmation(
	retained: Int,
	busy: Boolean = false,
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = { if (!busy) onDismiss() },
		title = { Text("Delete Android contact data from Clara?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("$retained synchronized contacts will be deleted from Clara's server, together with their phone-side provider mappings. Clara person knowledge already created through explicit linking remains. Nothing in Android Contacts is deleted.")
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm, enabled = !busy) { Text(if (busy) "Working…" else "Delete from Clara") } },
		dismissButton = { TextButton(onClick = onDismiss, enabled = !busy) { Text("Cancel") } },
	)
}

private fun contactFieldLabel(field: PhoneContactField): String =
	when (field) {
		PhoneContactField.NAMES -> "Names"
		PhoneContactField.PHONE_NUMBERS -> "Phone numbers"
		PhoneContactField.EMAIL_ADDRESSES -> "Email addresses"
		PhoneContactField.ORGANIZATIONS -> "Organizations and job titles"
		PhoneContactField.BIRTHDAYS -> "Birthdays"
		PhoneContactField.PHOTOS -> "Contact photos"
		PhoneContactField.RELATIONSHIPS -> "Relationship labels"
		PhoneContactField.NOTES -> "Notes"
	}

private val DEFAULT_CONTACT_FIELDS =
	setOf(
		PhoneContactField.NAMES,
		PhoneContactField.PHONE_NUMBERS,
		PhoneContactField.EMAIL_ADDRESSES,
		PhoneContactField.ORGANIZATIONS,
		PhoneContactField.BIRTHDAYS,
		PhoneContactField.RELATIONSHIPS,
		PhoneContactField.NOTES,
	)

@Composable
internal fun CalendarLinkagePrimer(
	onContinue: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Link Android calendars") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
				Text("Clara will read only the calendars you select. Writable calendars can be linked in both directions.")
				Text(
					"Existing Clara events remain in Clara unless you explicitly link them. Removing access never deletes either calendar's events.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		},
		confirmButton = { TextButton(onClick = onContinue) { Text("Continue") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
internal fun CalendarLinkageDialog(
	state: PhoneCalendarAccessState,
	initialDraft: PhoneCalendarDraft = PhoneCalendarDraft(state.selectedProviderIds),
	data: MirrorDb.PhoneCalendarDataSummary = MirrorDb.PhoneCalendarDataSummary(),
	actionError: String? = null,
	onSave: (Set<String>) -> Unit,
	onDraft: (PhoneCalendarDraft) -> Boolean = { true },
	onDisable: () -> Unit = {},
	onDelete: () -> Unit = {},
	onRetry: () -> Unit = {},
	onOpenAndroidSettings: () -> Unit = {},
	onDismiss: () -> Unit,
	onCancel: () -> Unit = onDismiss,
) {
	var draft by remember(initialDraft) { mutableStateOf(initialDraft) }
	fun updateDraft(next: PhoneCalendarDraft) {
		if (onDraft(next)) draft = next
	}
	val selected = draft.selectedProviderIds
	val duplicateNames = state.calendars.groupingBy { it.displayName.lowercase() }.eachCount().filterValues { it > 1 }.keys
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Calendars Clara can use") },
		text = {
			LazyColumn(Modifier.fillMaxWidth().heightIn(max = 520.dp)) {
				item {
					Column(Modifier.padding(bottom = 10.dp)) {
						Text(calendarDataSummary(data), style = MaterialTheme.typography.bodyMedium)
						Text(
							"Last collected ${state.lastCollectedAt.relativeTime()} · Last synced ${state.lastSyncedAt.relativeTime()}",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
						Text(
							"${data.pendingChanges} queued · ${data.failedChanges} failed",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
					}
				}
				actionError?.takeUnless { it == state.error }?.let { message ->
					item { Text(message, color = MaterialTheme.colorScheme.error) }
				}
				state.error?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
				if (!state.readGranted) {
					item {
						Text(
							"Android calendar permission is off. Collection and phone writes are paused; your previous selection remains available for recovery.",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
							modifier = Modifier.padding(bottom = 8.dp),
						)
					}
					item { TextButton(onClick = onOpenAndroidSettings) { Text("Open Android permissions") } }
				}
				if (state.readGranted && !state.writeGranted) {
					item {
						Text(
							"Android granted read-only access. You can include calendars now; Clara will not change them.",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
							modifier = Modifier.padding(bottom = 8.dp),
						)
					}
				}
				if (state.calendars.isEmpty()) {
					item { Text("Android reports no available calendars.") }
				}
				items(state.calendars, key = DeviceCalendar::providerCalendarId) { calendar ->
					val checked = calendar.providerCalendarId in selected
					Row(
						modifier =
							Modifier
								.fillMaxWidth()
							.toggleable(checked) {
								updateDraft(
									PhoneCalendarDraft(
										if (checked) selected - calendar.providerCalendarId else selected + calendar.providerCalendarId,
									),
								)
								}
								.padding(vertical = 8.dp),
						verticalAlignment = Alignment.CenterVertically,
					) {
						Checkbox(checked = checked, onCheckedChange = null)
						Column(Modifier.padding(start = 8.dp).weight(1f)) {
							Text(calendar.displayName, style = MaterialTheme.typography.bodyLarge)
							calendarDetail(calendar, duplicateNames)?.let { detail ->
								Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
							}
						}
					}
				}
				if (data.failedChanges > 0) {
					item { TextButton(onClick = onRetry) { Text("Retry failed calendar changes") } }
				}
				if (state.consented) {
					item { TextButton(onClick = onDisable) { Text("Turn off linkage") } }
				}
				if (state.consented || data.calendars > 0 || data.links > 0) {
					item { TextButton(onClick = onDelete) { Text("Delete Android calendar data from Clara") } }
				}
			}
		},
		confirmButton = { TextButton(onClick = { onSave(selected) }, enabled = state.readGranted) { Text("Save") } },
		dismissButton = { TextButton(onClick = onCancel) { Text("Cancel") } },
	)
}

@Composable
internal fun CalendarLinkageDisableConfirmation(
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Turn off calendar linkage?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text(
					"Clara will stop reading Android calendars and stop changing linked phone events. Your calendar selection and stable links are retained so linkage can resume safely. No events are deleted.",
				)
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm) { Text("Turn off") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Keep on") } },
	)
}

@Composable
internal fun CalendarDataDeleteConfirmation(
	data: MirrorDb.PhoneCalendarDataSummary,
	error: String? = null,
	onConfirm: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Delete Android calendar data from Clara?") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text(calendarDataSummary(data))
				Text(
					"Android-only imports and linkage records will be deleted from Clara. Events that already belong to Clara remain as ordinary Clara events. Nothing in Android Calendar is deleted.",
				)
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = onConfirm) { Text("Delete from Clara") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

internal fun calendarDataSummary(data: MirrorDb.PhoneCalendarDataSummary): String =
	"${data.calendars} calendars · ${data.links} links · ${data.importedEvents} Android-only imports · ${data.preservedEvents} Clara events preserved"

private fun CalendarConfigurationResult.calendarActionFeedback(success: String): String =
	when (this) {
		CalendarConfigurationResult.QUEUED -> success
		CalendarConfigurationResult.UNCHANGED -> success
		CalendarConfigurationResult.PERMISSION_REQUIRED -> "Android calendar permission is required."
		CalendarConfigurationResult.PROVIDER_UNAVAILABLE -> "Calendar change could not be queued. Try again."
	}

private fun CalendarConfigurationResult.isAccepted(): Boolean =
	this == CalendarConfigurationResult.QUEUED || this == CalendarConfigurationResult.UNCHANGED

private fun PhoneContactSyncResult.contactActionFeedback(success: String): String =
	when (this) {
		PhoneContactSyncResult.QUEUED, PhoneContactSyncResult.UNCHANGED -> success
		PhoneContactSyncResult.PERMISSION_REQUIRED -> "Android contact permission is required."
		PhoneContactSyncResult.PROVIDER_UNAVAILABLE -> "Contact change could not be completed. Try again."
	}

private fun PhoneContactSyncResult.isAccepted(): Boolean =
	this == PhoneContactSyncResult.QUEUED || this == PhoneContactSyncResult.UNCHANGED

private fun calendarDetail(
	calendar: DeviceCalendar,
	duplicateNames: Set<String>,
): String? {
	val access = if (calendar.writable) null else "Read-only"
	val account = calendar.accountName?.takeIf { calendar.displayName.lowercase() in duplicateNames }
	return listOfNotNull(account, access).joinToString(" · ").takeIf(String::isNotEmpty)
}

@Composable
internal fun NotificationAwarenessDialog(
	preferences: NotificationCapturePreferences,
	status: PhoneNotificationStatus,
	sources: List<MirrorDb.PhoneNotificationSource>,
	rulesVersion: Int,
	appMode: (String) -> NotificationCaptureMode,
	channelMode: (MirrorDb.PhoneNotificationSource) -> NotificationCaptureMode,
	onEnabled: (Boolean) -> Boolean,
	onSensitive: (Boolean) -> Boolean,
	onOngoing: (Boolean) -> Boolean,
	onSystem: (Boolean) -> Boolean,
	onRetentionDays: (Int) -> Boolean,
	onRetry: () -> Unit,
	onDelete: () -> Boolean,
	onAppMode: (String, NotificationCaptureMode) -> Boolean,
	onChannelMode: (MirrorDb.PhoneNotificationSource, NotificationCaptureMode) -> Boolean,
	onDismiss: () -> Unit,
) {
	var retentionMenu by remember { mutableStateOf(false) }
	var confirmDelete by remember { mutableStateOf(false) }
	var actionError by rememberSaveable { mutableStateOf<String?>(null) }
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Notification awareness") },
		text = {
			LazyColumn(
				Modifier.fillMaxWidth().heightIn(max = 520.dp),
				verticalArrangement = Arrangement.spacedBy(10.dp),
			) {
				item {
					Column {
						Text("${status.retained} retained · ${status.active} active", style = MaterialTheme.typography.bodyMedium)
						Text(
							"${status.pending} queued · ${status.failed} failed",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
						Text(
							"Last collected ${status.lastCollectedAt.relativeTime()} · Last synced ${status.lastSyncedAt.relativeTime()}",
							style = MaterialTheme.typography.bodySmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
					}
				}
				if (!confirmDelete) actionError?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
				item {
					SettingSwitch("Capture notifications", preferences.enabled, tag = "notification-capture") { value ->
						actionError = if (onEnabled(value)) null else "Could not save notification capture locally. Try again."
					}
				}
				item {
					SettingSwitch("Sensitive messages and calls", preferences.includeSensitive, tag = "notification-sensitive") { value ->
						actionError = if (onSensitive(value)) null else "Could not save the sensitive-source setting locally. Try again."
					}
				}
				item {
					SettingSwitch("Ongoing notifications", preferences.includeOngoing, tag = "notification-ongoing") { value ->
						actionError = if (onOngoing(value)) null else "Could not save the ongoing-notification setting locally. Try again."
					}
				}
				item {
					SettingSwitch("Android system sources", preferences.includeSystem, tag = "notification-system") { value ->
						actionError = if (onSystem(value)) null else "Could not save the system-source setting locally. Try again."
					}
				}
				item {
					Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
						Text("Keep history", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
						TextButton(onClick = { retentionMenu = true }) { Text("${preferences.retentionDays} days") }
						DropdownMenu(expanded = retentionMenu, onDismissRequest = { retentionMenu = false }) {
							listOf(7, 30, 90, 365).forEach { days ->
								DropdownMenuItem(
									text = { Text("$days days") },
									onClick = {
										retentionMenu = false
										actionError = if (onRetentionDays(days)) null else "Could not save the retention change locally. Try again."
									},
								)
							}
						}
					}
				}
				if (status.failed > 0) item { TextButton(onClick = onRetry) { Text("Retry failed") } }
				item { TextButton(onClick = { actionError = null; confirmDelete = true }) { Text("Delete history") } }
				item {
					Text(
						"Turning capture off stops new collection; history remains until expiry or deletion. Excluded content is not retained, but source names remain visible for selective inclusion. Include overrides category filters.",
						style = MaterialTheme.typography.bodySmall,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
				if (sources.isEmpty()) {
					item { Text("Sources appear here after Android grants access.", style = MaterialTheme.typography.bodyMedium) }
				} else {
					for ((packageName, appSources) in sources.groupBy { it.packageName }) {
						item(key = "app:$packageName:$rulesVersion") {
							RuleRow(
								name = appSources.first().appName,
								detail = packageName,
								mode = appMode(packageName),
								onMode = { mode ->
									actionError = if (onAppMode(packageName, mode)) null else "Could not save the app rule locally. Try again."
								},
							)
						}
						items(appSources, key = { "channel:${it.packageName}:${it.channelId}:$rulesVersion" }) { source ->
							RuleRow(
								name = source.channelName ?: source.channelId,
								detail = "Channel",
								mode = channelMode(source),
								onMode = { mode ->
									actionError = if (onChannelMode(source, mode)) null else "Could not save the channel rule locally. Try again."
								},
								indented = true,
							)
						}
					}
				}
			}
		},
		confirmButton = { TextButton(onClick = onDismiss) { Text("Done") } },
	)
	if (confirmDelete) {
		AlertDialog(
			onDismissRequest = { confirmDelete = false },
			title = { Text("Delete notification history?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("This deletes notification history from this phone and Clara. It does not dismiss notifications in Android.")
					actionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(onClick = {
					if (onDelete()) {
						actionError = null
						confirmDelete = false
					} else {
						actionError = "Could not save the history deletion locally. Try again."
					}
				}) { Text("Delete on phone and Clara") }
			},
			dismissButton = { TextButton(onClick = { actionError = null; confirmDelete = false }) { Text("Cancel") } },
		)
	}
}

private fun Long?.relativeTime(): String =
	this?.let {
		android.text.format.DateUtils.getRelativeTimeSpanString(
			it,
			System.currentTimeMillis(),
			android.text.format.DateUtils.MINUTE_IN_MILLIS,
		).toString()
	} ?: "never"

@Composable
private fun SettingSwitch(
	label: String,
	checked: Boolean,
	enabled: Boolean = true,
	tag: String? = null,
	onChecked: (Boolean) -> Unit,
) {
	Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
		Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
		Switch(
			checked = checked,
			enabled = enabled,
			onCheckedChange = onChecked,
			modifier = if (tag == null) Modifier else Modifier.testTag(tag),
		)
	}
}

@Composable
private fun RuleRow(
	name: String,
	detail: String,
	mode: NotificationCaptureMode,
	onMode: (NotificationCaptureMode) -> Unit,
	indented: Boolean = false,
) {
	Row(
		Modifier.fillMaxWidth().padding(start = if (indented) 16.dp else 0.dp, top = 4.dp, bottom = 4.dp),
		verticalAlignment = Alignment.CenterVertically,
	) {
		Column(Modifier.weight(1f)) {
			Text(name, style = MaterialTheme.typography.bodyMedium)
			Text(detail, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		TextButton(onClick = { onMode(mode.next()) }) { Text(mode.label()) }
	}
}

private fun NotificationCaptureMode.next(): NotificationCaptureMode =
	when (this) {
		NotificationCaptureMode.DEFAULT -> NotificationCaptureMode.INCLUDE
		NotificationCaptureMode.INCLUDE -> NotificationCaptureMode.EXCLUDE
		NotificationCaptureMode.EXCLUDE -> NotificationCaptureMode.DEFAULT
	}

private fun NotificationCaptureMode.label(): String =
	when (this) {
		NotificationCaptureMode.DEFAULT -> "Default"
		NotificationCaptureMode.INCLUDE -> "Include"
		NotificationCaptureMode.EXCLUDE -> "Exclude"
	}

@Composable
internal fun AccessRow(
	title: String,
	status: String,
	action: @Composable () -> Unit,
) {
	Row(
		modifier = Modifier.fillMaxWidth(),
		horizontalArrangement = Arrangement.spacedBy(12.dp),
		verticalAlignment = Alignment.CenterVertically,
	) {
		Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
			Text(title, style = MaterialTheme.typography.titleMedium)
			Text(status, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		action()
	}
}
