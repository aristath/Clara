package clara.app.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Button
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.lifecycle.lifecycleScope
import clara.app.system.chat.ChatModel
import clara.app.system.automation.AutomationLocalScheduler
import clara.app.system.data.ClaraRepository
import clara.app.system.data.ServiceClaraDataSource
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.pipe.ManualPairing
import clara.app.system.pipe.ManualPairingValidation
import clara.app.system.pipe.PairingInfo
import clara.app.system.pipe.QrPayload
import clara.app.system.notifications.ClaraNotifications
import clara.app.system.notifications.ClaraNotificationAppearance
import clara.app.system.notifications.NotificationVisibility
import clara.app.system.notifications.ReminderScheduler
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.ui.components.ClaraShell
import clara.app.ui.components.ChatHeaderAction
import clara.app.ui.components.ChatHeaderMenu
import clara.app.ui.components.ChatHeaderState
import clara.app.ui.components.claraStatusText
import clara.app.ui.design.ClaraPalette
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.design.ClaraTheme
import clara.app.ui.files.AndroidChatAttachmentUiActions
import clara.app.ui.invocation.AndroidInvocation
import clara.app.ui.invocation.invocationFromIntent
import clara.app.ui.navigation.AppDestination
import clara.app.ui.navigation.NavigationAction
import clara.app.ui.navigation.NavigationReducer
import clara.app.ui.navigation.rememberNavigationState
import clara.app.ui.screens.ArtifactsScreen
import clara.app.ui.screens.CalendarScreen
import clara.app.ui.screens.AutomationsScreen
import clara.app.ui.screens.ChatSurface
import clara.app.ui.screens.ConnectScreen
import clara.app.ui.screens.DiagnosticsScreen
import clara.app.ui.screens.FilesScreen
import clara.app.ui.screens.MemoryScreen
import clara.app.ui.screens.OverviewScreen
import clara.app.ui.screens.ProfileScreen
import clara.app.ui.screens.SkillsScreen
import clara.app.ui.screens.SettingsScreen
import clara.app.ui.screens.SettingsSection
import clara.app.ui.screens.TodosScreen
import clara.app.ui.widget.ClaraActionsWidgetProvider
import clara.app.ui.widget.TodoWidgetProvider
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
	private val pairingLink = mutableStateOf<String?>(null)
	private val requestedDestination = mutableStateOf<AppDestination?>(null)
	private val requestedEntityId = mutableStateOf<String?>(null)
	private val requestedInvocation = mutableStateOf<AndroidInvocation?>(null)
	private val requestedSettingsSection = mutableStateOf<SettingsSection?>(null)
	private val pendingUploadRevision = mutableIntStateOf(0)
	private val invocationError = mutableStateOf<String?>(null)

	override fun onStart() {
		super.onStart()
		ClaraNotifications.visibility = ClaraNotifications.visibility.copy(appVisible = true)
		lifecycleScope.launch { PhoneDeviceCommands.fulfillForegroundLocationRequests(this@MainActivity) }
		cancelPendingBackgroundStop()
		if (DataSyncService.hasPairing(this)) {
			lifecycleScope.launch(Dispatchers.IO) {
				clara.app.system.sync.MirrorDb(this@MainActivity).use {
					ReminderScheduler.reconcile(this@MainActivity, it, force = true)
					AutomationLocalScheduler.reconcile(this@MainActivity, it, force = true)
				}
			}
			DataSyncService.start(this)
		}
	}

	override fun onStop() {
		scheduleBackgroundStop(applicationContext)
		super.onStop()
	}

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		acceptIntent(intent)
		setContent {
			var palette by remember { mutableStateOf(ClaraPalettePreference.load(this@MainActivity)) }
			ClaraTheme(palette) {
				Surface(
					modifier = Modifier.fillMaxSize(),
					color = MaterialTheme.colorScheme.background,
					contentColor = MaterialTheme.colorScheme.onBackground,
				) {
					ClaraApp(
						palette = palette,
						onPaletteChanged = { selected ->
							val saved = ClaraPalettePreference.save(this@MainActivity, selected)
							if (saved) {
								palette = selected
								ClaraNotificationAppearance.refreshActive(this@MainActivity)
								TodoWidgetProvider.updateAll(this@MainActivity)
								ClaraActionsWidgetProvider.updateAll(this@MainActivity)
							}
							saved
						},
						pairingLink = pairingLink.value,
						requestedDestination = requestedDestination.value,
						requestedEntityId = requestedEntityId.value,
						requestedInvocation = requestedInvocation.value,
						requestedSettingsSection = requestedSettingsSection.value,
						pendingUploadRevision = pendingUploadRevision.intValue,
						invocationError = invocationError.value,
						onPairingLinkConsumed = { pairingLink.value = null },
					)
				}
			}
		}
	}

	override fun onNewIntent(intent: Intent) {
		super.onNewIntent(intent)
		setIntent(intent)
		acceptIntent(intent)
	}

	internal fun acceptIntent(intent: Intent?) {
		pairingLink.value = intent?.dataString
		requestedEntityId.value = intent?.getStringExtra(ClaraNotifications.EXTRA_ENTITY_ID)
		val invocation = invocationFromIntent(intent, sourcePackage = referrer?.takeIf { it.scheme == "android-app" }?.host)
		requestedInvocation.value = invocation
		requestedDestination.value = invocation?.destination ?: destinationFromIntent(intent)
		requestedSettingsSection.value =
			intent?.getStringExtra(EXTRA_SETTINGS_SECTION)
				?.let { name -> SettingsSection.entries.firstOrNull { it.name == name } }
		invocationError.value =
			invocation?.rejectedStreamCount?.takeIf { it > 0 }?.let { count ->
				"$count shared item${if (count == 1) " was" else "s were"} unavailable because Android did not provide readable content."
			}
		if (invocation == null) return
		lifecycleScope.launch {
			var invocationTargetReady = true
			if (invocation.createNewChat) {
				withContext(Dispatchers.IO) { ChatModel(applicationContext).use { chat ->
				if (!chat.newChat()) {
					invocationTargetReady = false
					invocationError.value = "Couldn’t save the new chat locally. Free storage and try sharing again."
				} else if (
					invocation.externalContexts.isNotEmpty() &&
					!chat.updateDraftExternalContexts(
						(chat.draftExternalContexts() + invocation.externalContexts).distinctBy { context ->
							listOf(context.source, context.packageName, context.uri, context.text, context.capturedAt.toString())
						},
					)
				) {
					invocationTargetReady = false
					invocationError.value = "Couldn’t retain the shared context locally. Free storage and try sharing again."
				}
				} }
			}
			if (invocationTargetReady && invocation.streams.isNotEmpty()) {
				val actions = AndroidChatAttachmentUiActions(applicationContext)
				val targetSessionId = withContext(Dispatchers.IO) { ChatModel(applicationContext).use { it.activeSessionId } }
				val failures =
					invocation.streams.count { rawUri ->
						runCatching { actions.stageAttachment(Uri.parse(rawUri), invocation.mimeType, targetSessionId) }.isFailure
					}
				pendingUploadRevision.intValue += 1
				if (failures > 0) {
					invocationError.value =
						"Couldn’t prepare $failures shared file${if (failures == 1) "" else "s"}. The other items are still available."
				}
			}
		}
		intent?.let { consumed ->
			lifecycleHandler.post {
				if (this.intent === consumed) setIntent(sanitizeConsumedInvocationIntent(consumed, invocation.destination))
			}
		}
	}

	companion object {
		const val ACTIVITY_REPLACEMENT_GRACE_MS = 1_000L
		const val EXTRA_DESTINATION = "clara.destination"
		const val EXTRA_SETTINGS_SECTION = "clara.settings.section"
		val lifecycleHandler = Handler(Looper.getMainLooper())
		var pendingBackgroundStop: Runnable? = null

		fun cancelPendingBackgroundStop() {
			pendingBackgroundStop?.let(lifecycleHandler::removeCallbacks)
			pendingBackgroundStop = null
		}

		fun scheduleBackgroundStop(context: Context) {
			cancelPendingBackgroundStop()
			val scheduledPairingEpoch = DataSyncService.pairingEpoch()
			pendingBackgroundStop =
				Runnable {
					pendingBackgroundStop = null
					val appStillVisible =
						ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
					if (!appStillVisible) {
						ClaraNotifications.visibility = ClaraNotifications.visibility.copy(appVisible = false)
						if (!shouldApplyScheduledBackgroundStop(scheduledPairingEpoch, DataSyncService.pairingEpoch(), appStillVisible)) {
							return@Runnable
						}
						ProcessLifecycleOwner.get().lifecycleScope.launch(Dispatchers.IO) {
							if (DataSyncService.hasPairing(context)) {
								clara.app.system.sync.MirrorDb(context).use { PhoneDeviceCommands.reconcile(context, it) }
							}
							if (!DataSyncService.keepLiveInBackground(context)) {
								DataSyncService.stopLive(context)
								if (DataSyncService.hasPairing(context)) ClaraBackgroundSync.enqueueCatchUp(context)
							}
						}
					}
				}
				.also { lifecycleHandler.postDelayed(it, ACTIVITY_REPLACEMENT_GRACE_MS) }
		}
	}

}

internal fun shouldApplyScheduledBackgroundStop(
	scheduledPairingEpoch: Long,
	currentPairingEpoch: Long,
	appStillVisible: Boolean,
): Boolean = !appStillVisible && scheduledPairingEpoch == currentPairingEpoch

internal fun destinationFromIntent(intent: Intent?): AppDestination? =
	destinationFromName(
		intent?.getStringExtra(ClaraNotifications.EXTRA_DESTINATION)
			?: intent?.getStringExtra(MainActivity.EXTRA_DESTINATION),
	)

internal fun destinationFromName(name: String?): AppDestination? =
	name?.let { runCatching { AppDestination.valueOf(it) }.getOrNull() }

internal fun sanitizeConsumedInvocationIntent(
	intent: Intent,
	destination: AppDestination,
): Intent =
	intent.apply {
		action = Intent.ACTION_MAIN
		data = null
		type = null
		clipData = null
		removeExtra(Intent.EXTRA_TEXT)
		removeExtra(Intent.EXTRA_STREAM)
		removeExtra(Intent.EXTRA_SUBJECT)
		removeExtra(Intent.EXTRA_TITLE)
		removeExtra(Intent.EXTRA_PROCESS_TEXT)
		removeExtra(Intent.EXTRA_PROCESS_TEXT_READONLY)
		removeExtra(Intent.EXTRA_REFERRER)
		removeExtra(Intent.EXTRA_REFERRER_NAME)
		removeExtra(MainActivity.EXTRA_SETTINGS_SECTION)
		putExtra(MainActivity.EXTRA_DESTINATION, destination.name)
	}

@Composable
fun ClaraApp(
	palette: ClaraPalette = ClaraPalette.Default,
	onPaletteChanged: (ClaraPalette) -> Boolean = { true },
	pairingLink: String? = null,
	requestedDestination: AppDestination? = null,
	requestedEntityId: String? = null,
	requestedInvocation: AndroidInvocation? = null,
	requestedSettingsSection: SettingsSection? = null,
	pendingUploadRevision: Int = 0,
	invocationError: String? = null,
	onPairingLinkConsumed: () -> Unit = {},
	cameraPermissionGranted: (() -> Boolean)? = null,
	requestCameraPermission: (((Boolean) -> Unit) -> Unit)? = null,
	openAppSettings: (() -> Unit)? = null,
	savePairing: (Context, String, String, String, Int, String?, String?) -> Boolean = DataSyncService::savePairing,
	modifier: Modifier = Modifier,
) {
	val context = LocalContext.current
	var cleanupPending by remember { mutableStateOf(DataSyncService.hasPendingUnpair(context)) }
	var cleanupError by rememberSaveable { mutableStateOf<String?>(null) }
	var cleanupAttempt by remember { mutableIntStateOf(0) }
	var paired by remember { mutableStateOf(!cleanupPending && DataSyncService.hasPairing(context)) }
	var boxKey by remember { mutableStateOf("") }
	var user by remember { mutableStateOf("") }
	var onion by remember { mutableStateOf("") }
	var port by remember { mutableStateOf("4100") }
	var pin by remember { mutableStateOf("") }
	var showScanner by rememberSaveable { mutableStateOf(false) }
	var scanError by rememberSaveable { mutableStateOf<String?>(null) }
	var manualError by rememberSaveable { mutableStateOf<String?>(null) }
	var cameraPermissionDenied by rememberSaveable { mutableStateOf(false) }
	var showManual by rememberSaveable { mutableStateOf(false) }
	var showNotificationPrimer by rememberSaveable { mutableStateOf(false) }
	val notificationPrefs = remember(context) { context.getSharedPreferences("notification_preferences", Context.MODE_PRIVATE) }

	LaunchedEffect(cleanupPending, cleanupAttempt) {
		if (!cleanupPending) return@LaunchedEffect
		cleanupError = null
		val completed = withContext(Dispatchers.IO) { DataSyncService.finishPendingUnpair(context) }
		if (completed) {
			cleanupPending = false
		} else {
			cleanupError = "Android couldn’t finish erasing Clara’s local data. Free storage and retry cleanup."
		}
	}

	fun notificationPermissionGranted(): Boolean =
		ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

	val notificationPermission =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
			if (granted) {
				ProcessLifecycleOwner.get().lifecycleScope.launch(Dispatchers.IO) {
					clara.app.system.sync.MirrorDb(context).use {
						ClaraNotifications.reconcile(context, it)
						ReminderScheduler.reconcile(context, it, force = true)
					}
				}
			}
		}

	LaunchedEffect(paired) {
		if (paired && !notificationPermissionGranted() && !notificationPrefs.getBoolean("permission_asked", false)) {
			showNotificationPrimer = true
		}
	}

	LaunchedEffect(paired) {
		if (paired) DataSyncService.start(context)
	}

	fun onCameraPermissionResult(granted: Boolean) {
		cameraPermissionDenied = !granted
		if (granted) {
			scanError = null
			showScanner = true
		} else {
			scanError = "Camera permission is required to scan the pairing code"
		}
	}

	val cameraPermission =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission(), ::onCameraPermissionResult)

	fun requestScanner() {
		scanError = null
		cameraPermissionDenied = false
		val granted =
			cameraPermissionGranted?.invoke()
				?: (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
		if (granted) {
			onCameraPermissionResult(true)
		} else {
			requestCameraPermission?.invoke(::onCameraPermissionResult)
				?: cameraPermission.launch(Manifest.permission.CAMERA)
		}
	}

	fun openCameraSettings() {
		val action = openAppSettings
		if (action != null) {
			action()
		} else {
			context.startActivity(
				Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")),
			)
		}
	}

	fun pair(info: PairingInfo) {
		scanError = null
		cameraPermissionDenied = false
		if (paired && !DataSyncService.isPairedBox(context, info.boxPubkeyB64)) {
			scanError = "That code belongs to another Clara box. Disconnect this phone first."
			return
		}
		val saved = savePairing(context, info.boxPubkeyB64, "", info.onion, info.port, null, info.pairingToken)
		if (!saved) {
			scanError = "Couldn’t save this pairing on the phone. Free storage and scan the code again."
			return
		}
		showScanner = false
		paired = true
	}

	LaunchedEffect(pairingLink) {
		val raw = pairingLink ?: return@LaunchedEffect
		val info = QrPayload.parse(raw)
		when {
			info == null -> scanError = "That pairing link is not valid"
			info.expired() -> scanError = "The pairing link expired — refresh it on Clara's Connect screen"
			else -> pair(info)
		}
		cameraPermissionDenied = false
		onPairingLinkConsumed()
	}

	Box(modifier.fillMaxSize()) {
		if (cleanupPending) {
			PendingUnpairRecoveryPanel(
				error = cleanupError,
				onRetry = { cleanupAttempt += 1 },
			)
		} else if (!paired) {
			PairingPanel(
				boxKey = boxKey,
				onBoxKey = { boxKey = it; manualError = null },
				user = user,
				onUser = { user = it; manualError = null },
				onion = onion,
				onOnion = { onion = it; manualError = null },
				port = port,
				onPort = { port = it; manualError = null },
				pin = pin,
				onPin = { pin = it; manualError = null },
				scanError = scanError,
				manualError = manualError,
				cameraPermissionDenied = cameraPermissionDenied,
				showManual = showManual,
				onToggleManual = { showManual = it },
				onScanClick = ::requestScanner,
				onOpenCameraSettings = ::openCameraSettings,
				onManualConnect = {
					when (val result = ManualPairing.validate(boxKey, user, onion, port, pin)) {
						is ManualPairingValidation.Invalid -> manualError = result.message
						is ManualPairingValidation.Valid -> {
							val recovery = result.pairing
							val saved =
								savePairing(
									context,
									recovery.boxPubkeyB64,
									recovery.user,
									recovery.onion,
									recovery.port,
									recovery.pin,
									null,
								)
							if (!saved) {
								manualError = "Couldn’t save this pairing on the phone. Free storage and try again."
							} else {
								pin = ""
								manualError = null
								paired = true
							}
						}
					}
				},
			)
		} else {
			PairedClaraApp(
				context,
				palette,
				onPaletteChanged,
				requestedDestination,
				requestedEntityId,
				requestedInvocation,
				requestedSettingsSection,
				pendingUploadRevision,
				invocationError,
				onRepair = ::requestScanner,
				onUnpaired = {
					paired = false
					cleanupPending = DataSyncService.hasPendingUnpair(context)
				},
			)
		}

		if (showScanner) {
			Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
				QrScannerView(
					onResult = { raw ->
						val info = QrPayload.parse(raw)
						when {
							info == null -> scanError = "That's not a Clara pairing code"
							info.expired() -> scanError = "The code expired — refresh it on the Connect screen"
							else -> pair(info)
						}
					},
					onCameraError = { message ->
						scanError = "Camera unavailable: $message"
						cameraPermissionDenied = false
						showScanner = false
					},
				)
				Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.background.copy(alpha = 0.86f)).padding(16.dp)) {
					Text("Point the camera at the code on Clara's Connect screen", style = MaterialTheme.typography.bodyLarge)
					scanError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
				}
				OutlinedButton(
					onClick = { showScanner = false },
					modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 32.dp),
				) { Text("Cancel") }
			}
		}
		if (paired && !showScanner && scanError != null) {
			AlertDialog(
				onDismissRequest = { scanError = null; cameraPermissionDenied = false },
				title = { Text("Could not re-pair") },
				text = { Text(scanError.orEmpty()) },
				confirmButton = {
					if (cameraPermissionDenied) {
						TextButton(onClick = { scanError = null; cameraPermissionDenied = false; openCameraSettings() }) {
							Text("Open camera settings")
						}
					} else {
						TextButton(onClick = { scanError = null }) { Text("Close") }
					}
				},
				dismissButton =
					if (cameraPermissionDenied) {
						{ TextButton(onClick = { scanError = null; cameraPermissionDenied = false }) { Text("Close") } }
					} else {
						null
					},
			)
		}
		if (showNotificationPrimer) {
			NotificationPermissionPrimer(
				onAllow = {
					notificationPrefs.edit().putBoolean("permission_asked", true).commit().also { saved ->
						if (saved) {
							showNotificationPrimer = false
							notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
						}
					}
				},
				onNotNow = {
					notificationPrefs.edit().putBoolean("permission_asked", true).commit().also { saved ->
						if (saved) showNotificationPrimer = false
					}
				},
			)
		}
	}
}

@Composable
internal fun PendingUnpairRecoveryPanel(
	error: String?,
	onRetry: () -> Unit,
) {
	Column(
		modifier = Modifier.fillMaxSize().padding(28.dp),
		verticalArrangement = Arrangement.Center,
		horizontalAlignment = Alignment.CenterHorizontally,
	) {
		Text("Finishing secure cleanup", style = MaterialTheme.typography.headlineSmall)
		Text(
			"Clara will not reconnect or accept another pairing until the interrupted local cleanup is complete.",
			style = MaterialTheme.typography.bodyLarge,
			modifier = Modifier.padding(top = 8.dp),
		)
		error?.let {
			Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(top = 12.dp))
			Button(onClick = onRetry, modifier = Modifier.padding(top = 12.dp)) { Text("Retry cleanup") }
		}
	}
}

@Composable
internal fun NotificationPermissionPrimer(
	onAllow: () -> Boolean,
	onNotNow: () -> Boolean,
) {
	var error by remember { mutableStateOf<String?>(null) }
	fun answer(action: () -> Boolean) {
		if (!action()) error = "Couldn’t save this notification choice. Free storage and try again."
	}
	AlertDialog(
		onDismissRequest = {},
		title = { Text("Stay in the loop") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("Allow Clara to show finished replies and reminders. Background checks remain battery-efficient and use Tor only.")
				error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = {
			TextButton(onClick = { answer(onAllow) }) { Text("Allow notifications") }
		},
		dismissButton = {
			TextButton(onClick = { answer(onNotNow) }) { Text("Not now") }
		},
	)
}

@Composable
private fun PairedClaraApp(
	context: Context,
	palette: ClaraPalette,
	onPaletteChanged: (ClaraPalette) -> Boolean,
	requestedDestination: AppDestination?,
	requestedEntityId: String?,
	requestedInvocation: AndroidInvocation?,
	requestedSettingsSection: SettingsSection?,
	pendingUploadRevision: Int,
	invocationError: String?,
	onRepair: () -> Unit,
	onUnpaired: () -> Unit,
) {
	val source = remember(context) { ServiceClaraDataSource(context) }
	val repository = remember(source) { ClaraRepository(source) }
	val chat = remember(context) { ChatModel(context) }
	val actionScope = rememberCoroutineScope()
	val connection by repository.connection.collectAsState()
	val statusFlow = remember(repository) { repository.observeRows("status") }
	val failedChangesFlow = remember(repository) { repository.observeFailedChanges() }
	val statusRows by statusFlow.collectAsState(initial = emptyList())
	val failedChanges by failedChangesFlow.collectAsState(initial = emptyList())
	val mirrorRevision by DataSyncService.dataRevision.collectAsState()
	var navigation by rememberNavigationState()
	var chatHeaderAction by remember { mutableStateOf<ChatHeaderAction?>(null) }
	var chatHeaderState by remember { mutableStateOf(ChatHeaderState()) }
	var chatRevision by remember { mutableIntStateOf(0) }
	var chatSelectionError by remember { mutableStateOf<String?>(null) }
	var filesStartOnPhone by rememberSaveable { mutableStateOf(false) }
	LaunchedEffect(Unit) {
		DataSyncService.dataRevision.collect {
			PhoneDeviceCommands.fulfillForegroundLocationRequests(context)
		}
	}
	LaunchedEffect(requestedInvocation?.id) {
		val invocation = requestedInvocation ?: return@LaunchedEffect
		if (invocation.createNewChat) {
			val invocationPrepared = withContext(Dispatchers.IO) {
				if (!chat.newChat()) {
					InvocationChatPreparation.NEW_CHAT_FAILED
				} else if (
					invocation.externalContexts.isNotEmpty() &&
					!chat.updateDraftExternalContexts(
						(chat.draftExternalContexts() + invocation.externalContexts).distinctBy { context ->
							listOf(context.source, context.packageName, context.uri, context.text, context.capturedAt.toString())
						},
					)
				) {
					InvocationChatPreparation.CONTEXT_FAILED
				} else {
					InvocationChatPreparation.READY
				}
			}
			if (invocationPrepared == InvocationChatPreparation.NEW_CHAT_FAILED) {
				chatSelectionError = "Couldn’t save the new chat locally. Free storage and try sharing again."
			} else if (invocationPrepared == InvocationChatPreparation.CONTEXT_FAILED) {
				chatSelectionError = "Couldn’t retain the shared context locally. Free storage and try sharing again."
			} else {
				chatSelectionError = null
			}
		}
	}
	LaunchedEffect(requestedDestination, requestedEntityId) {
		if (requestedDestination != null) {
			filesStartOnPhone = false
			if (requestedDestination == AppDestination.CHAT && !requestedEntityId.isNullOrBlank()) {
				chatSelectionError =
					if (withContext(Dispatchers.IO) { chat.setActiveSession(requestedEntityId) }) null
					else "Couldn’t save the requested chat selection locally. Free storage and try again."
			}
			navigation = NavigationReducer.reduce(navigation, NavigationAction.Select(requestedDestination))
		}
	}
	LaunchedEffect(navigation.destination, chat.activeSessionId) {
		ClaraNotifications.visibility =
			NotificationVisibility(
				appVisible = true,
				destination = navigation.destination.name,
				entityId = if (navigation.destination == AppDestination.CHAT) chat.activeSessionId else null,
			)
	}
	LaunchedEffect(connection.connected, chatRevision, chat.activeSessionId) {
		if (connection.connected) chat.activeSessionId?.let { DataSyncService.INSTANCE?.ensureChatHistoryCached(it) }
	}

	DisposableEffect(repository, chat) {
		val detachChatChanges = chat.onChange { chatRevision += 1 }
		onDispose {
			detachChatChanges()
			ProcessLifecycleOwner.get().lifecycleScope.launch(Dispatchers.IO) {
				repository.close()
				chat.close()
			}
		}
	}
	var drawerChatSessions by remember(chat) { mutableStateOf<List<clara.app.system.chat.ChatSession>>(emptyList()) }
	LaunchedEffect(chat, mirrorRevision, chatRevision) {
		drawerChatSessions = withContext(Dispatchers.IO) { chat.sessions() }
	}
	ClaraShell(
		navigation = navigation,
		connection = connection,
		statusText = claraStatusText(statusRows),
		syncIssueCount = failedChanges.size,
		chatSessions = drawerChatSessions,
		activeChatSessionId = chat.activeSessionId,
		onChatSessionSelected = { sessionId ->
			actionScope.launch {
				chatSelectionError =
					if (withContext(Dispatchers.IO) { chat.setActiveSession(sessionId) }) null
					else "Couldn’t save that chat selection locally. Free storage and try again."
				if (chatSelectionError == null) DataSyncService.INSTANCE?.ensureChatHistoryCached(sessionId)
				navigation = NavigationReducer.reduce(navigation, NavigationAction.Select(AppDestination.CHAT))
			}
		},
		onNavigate = { action ->
			filesStartOnPhone = false
			navigation = NavigationReducer.reduce(navigation, action)
		},
		headerActions = {
			if (navigation.destination == AppDestination.CHAT) {
				ChatHeaderMenu(chatHeaderState, onAction = { chatHeaderAction = it })
			}
		},
	) {
		when (navigation.destination) {
			AppDestination.CHAT ->
				ChatSurface(
					repository = repository,
					controller = chat,
					headerAction = chatHeaderAction ?: ChatHeaderAction.NONE,
					onHeaderActionHandled = { chatHeaderAction = null },
					onHeaderStateChanged = { chatHeaderState = it },
					draftRefreshRequest = requestedInvocation?.id,
					composerFocusRequest = requestedInvocation?.takeIf { it.focusComposer }?.id,
					pendingUploadRevision = pendingUploadRevision,
					invocationError = listOfNotNull(invocationError, chatSelectionError).joinToString("\n").takeIf(String::isNotEmpty),
				)
			AppDestination.CALENDAR ->
				CalendarScreen(
					repository,
					initialEventId = requestedEntityId?.takeIf { requestedDestination == AppDestination.CALENDAR }?.toIntOrNull(),
				)
			AppDestination.TODOS ->
				TodosScreen(
					repository,
					initialTodoId = requestedEntityId?.takeIf { requestedDestination == AppDestination.TODOS }?.toIntOrNull(),
					initialCreateRequest = requestedInvocation?.takeIf { it.createTodo }?.id,
					initialCreateTitle = requestedInvocation?.takeIf { it.createTodo }?.todoTitle,
					initialCreateDescription = requestedInvocation?.takeIf { it.createTodo }?.todoDescription,
				)
			AppDestination.AUTOMATIONS -> AutomationsScreen(repository)
			AppDestination.OVERVIEW ->
				OverviewScreen(
					repository = repository,
						onOpenChat = { sessionId ->
							actionScope.launch {
								chatSelectionError =
									if (withContext(Dispatchers.IO) { chat.setActiveSession(sessionId) }) null
									else "Couldn’t save that chat selection locally. Free storage and try again."
								navigation = NavigationReducer.reduce(navigation, NavigationAction.Select(AppDestination.CHAT))
							}
					},
					onOpenCalendar = {
						navigation = NavigationReducer.reduce(navigation, NavigationAction.Select(AppDestination.CALENDAR))
					},
					onOpenTodos = {
						navigation = NavigationReducer.reduce(navigation, NavigationAction.Select(AppDestination.TODOS))
					},
				)
			AppDestination.PROFILE -> ProfileScreen(repository)
			AppDestination.CONNECT ->
				ConnectScreen(repository, onRepair = onRepair) { targetContext ->
					if (!DataSyncService.beginUnpair(targetContext)) {
						false
					} else {
						ProcessLifecycleOwner.get().lifecycleScope.launch(Dispatchers.IO) {
							repository.close()
							chat.close()
							withContext(Dispatchers.Main) { onUnpaired() }
						}
						true
					}
				}
			AppDestination.DIAGNOSTICS -> DiagnosticsScreen(repository)
			AppDestination.FILES -> FilesScreen(repository, startOnPhone = filesStartOnPhone)
			AppDestination.ARTIFACTS -> ArtifactsScreen(repository)
			AppDestination.MEMORY -> MemoryScreen(repository)
			AppDestination.SKILLS -> SkillsScreen(repository)
			AppDestination.SETTINGS ->
				SettingsScreen(
					repository = repository,
					palette = palette,
					onPaletteChanged = onPaletteChanged,
					initialSection = requestedSettingsSection,
					onOpenPhoneFolders = {
						filesStartOnPhone = true
						navigation = NavigationReducer.reduce(navigation, NavigationAction.Select(AppDestination.FILES))
					},
				)
		}
	}
}

private enum class InvocationChatPreparation {
	READY,
	NEW_CHAT_FAILED,
	CONTEXT_FAILED,
}

@Composable
fun PairingPanel(
	boxKey: String,
	onBoxKey: (String) -> Unit,
	user: String,
	onUser: (String) -> Unit,
	onion: String,
	onOnion: (String) -> Unit,
	port: String,
	onPort: (String) -> Unit,
	pin: String,
	onPin: (String) -> Unit,
	scanError: String?,
	manualError: String?,
	cameraPermissionDenied: Boolean,
	showManual: Boolean,
	onToggleManual: (Boolean) -> Unit,
	onScanClick: () -> Unit,
	onOpenCameraSettings: () -> Unit,
	onManualConnect: () -> Unit,
) {
	Column(
		modifier = Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(24.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		Text("Connect to Clara", style = MaterialTheme.typography.headlineSmall)
		Text(
			"Open Clara's web UI → Connect, then scan the code. Scanning is the whole pairing — nothing else to enter.",
			style = MaterialTheme.typography.bodySmall,
		)
		Button(onClick = onScanClick, modifier = Modifier.fillMaxWidth()) { Text("Scan QR code") }
		scanError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
		if (cameraPermissionDenied) {
			TextButton(onClick = onOpenCameraSettings) { Text("Open camera settings") }
		}
		HorizontalDivider()
		TextButton(onClick = { onToggleManual(!showManual) }) {
			Text(if (showManual) "Hide manual pairing" else "Manual pairing (advanced)")
		}
		if (showManual) {
			Text(
				"Recovery path only — box public key, your username, Clara's onion address, and the PIN for first pairing.",
				style = MaterialTheme.typography.bodySmall,
			)
			OutlinedTextField(boxKey, onBoxKey, label = { Text("Box public key (base64)") }, modifier = Modifier.fillMaxWidth())
			OutlinedTextField(user, onUser, label = { Text("User") }, modifier = Modifier.fillMaxWidth())
			OutlinedTextField(onion, onOnion, label = { Text("Onion address") }, modifier = Modifier.fillMaxWidth())
			OutlinedTextField(port, onPort, label = { Text("Port") }, modifier = Modifier.width(112.dp))
			OutlinedTextField(
				pin,
				onPin,
				label = { Text("4-digit PIN") },
				visualTransformation = PasswordVisualTransformation(),
				keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
				singleLine = true,
				isError = manualError != null,
				modifier = Modifier.fillMaxWidth(),
			)
			manualError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
			Button(
				onClick = onManualConnect,
				enabled = boxKey.isNotBlank() && user.isNotBlank() && onion.isNotBlank() && port.isNotBlank() && pin.isNotBlank(),
				modifier = Modifier.fillMaxWidth(),
			) { Text("Connect") }
		}
	}
}
