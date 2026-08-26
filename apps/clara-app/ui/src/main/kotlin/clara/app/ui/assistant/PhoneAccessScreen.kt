package clara.app.ui.assistant

import android.Manifest
import android.app.StatusBarManager
import android.app.role.RoleManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.drawable.Icon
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
import androidx.compose.material3.Button
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import clara.app.ui.R
import clara.app.ui.tile.QuickPromptTileService
import clara.app.system.notifications.NotificationCaptureMode
import clara.app.system.notifications.NotificationCapturePreferences
import clara.app.system.notifications.PhoneNotificationAccess
import clara.app.system.notifications.PhoneNotificationPreview
import clara.app.system.notifications.PhoneNotificationStatus
import clara.app.system.sync.MirrorDb

internal data class AssistantAccessState(
	val roleAvailable: Boolean,
	val roleHeld: Boolean,
	val serviceActive: Boolean = roleHeld,
	val microphoneGranted: Boolean,
	val onDeviceSpeechAvailable: Boolean = true,
	val notificationListenerGranted: Boolean = false,
	val notificationCapture: NotificationCapturePreferences = NotificationCapturePreferences(),
	val notificationSources: List<MirrorDb.PhoneNotificationSource> = emptyList(),
	val notificationStatus: PhoneNotificationStatus = PhoneNotificationStatus(),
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

	fun state(): AssistantAccessState =
		AssistantAccessState(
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
			notificationCapture = notifications.capturePreferences(),
			notificationSources = notifications.sources(),
			notificationStatus = notifications.status(),
		)

	fun requestRoleIntent(): Intent? =
		roles?.takeIf { it.isRoleAvailable(RoleManager.ROLE_ASSISTANT) }?.createRequestRoleIntent(RoleManager.ROLE_ASSISTANT)

	fun assistantSettingsIntent(): Intent = Intent(Settings.ACTION_VOICE_INPUT_SETTINGS)

	fun notificationSettingsIntent(): Intent = notifications.detailSettingsIntent()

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
fun PhoneAccessPanel() {
	val context = LocalContext.current
	val lifecycleOwner = LocalLifecycleOwner.current
	val access = remember(context) { AndroidAssistantAccess(context) }
	var state by remember(access) { mutableStateOf(access.state()) }
	var tileRequest by remember { mutableStateOf<QuickSettingsTileRequest?>(null) }
	var showNotificationSettings by remember { mutableStateOf(false) }
	var notificationPrimerAction by remember { mutableStateOf<NotificationPrimerAction?>(null) }
	var notificationRulesVersion by remember { mutableIntStateOf(0) }
	val roleRequest =
		rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
			state = access.state()
		}
	val microphoneRequest =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
			state = access.state()
		}

	DisposableEffect(lifecycleOwner, access) {
		val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) state = access.state() }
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
		quickSettingsTileStatus = tileRequest?.message(),
		onAddQuickSettingsTile = { access.requestQuickPromptTile { tileRequest = it } },
	)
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
			onEnabled = { access.setNotificationCaptureEnabled(it); state = access.state() },
			onSensitive = { access.setIncludeSensitive(it); state = access.state() },
			onOngoing = { access.setIncludeOngoing(it); state = access.state() },
			onSystem = { access.setIncludeSystem(it); state = access.state() },
			onRetentionDays = { access.setRetentionDays(it); state = access.state() },
			onRetry = { access.retryNotificationFailures(); state = access.state() },
			onDelete = { access.deleteNotificationHistory(); state = access.state() },
			onAppMode = { packageName, mode -> access.setAppMode(packageName, mode); notificationRulesVersion += 1 },
			onChannelMode = { source, mode -> access.setChannelMode(source, mode); notificationRulesVersion += 1 },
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
internal fun PhoneAccessPanel(
	state: AssistantAccessState,
	onRequestAssistant: () -> Unit,
	onRequestMicrophone: () -> Unit,
	onOpenAssistantSettings: () -> Unit,
	onOpenNotificationAccess: () -> Unit = {},
	onEnableNotificationCapture: () -> Unit = {},
	onManageNotificationCapture: () -> Unit = {},
	quickSettingsTileStatus: String? = null,
	onAddQuickSettingsTile: () -> Unit,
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
		Text(
			"When invoked, Clara can receive the visible assist context Android provides. Password fields, blocked views, secure screens, and denied content are never bypassed.",
			style = MaterialTheme.typography.bodySmall,
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
	}
}

@Composable
internal fun NotificationAwarenessDialog(
	preferences: NotificationCapturePreferences,
	status: PhoneNotificationStatus,
	sources: List<MirrorDb.PhoneNotificationSource>,
	rulesVersion: Int,
	appMode: (String) -> NotificationCaptureMode,
	channelMode: (MirrorDb.PhoneNotificationSource) -> NotificationCaptureMode,
	onEnabled: (Boolean) -> Unit,
	onSensitive: (Boolean) -> Unit,
	onOngoing: (Boolean) -> Unit,
	onSystem: (Boolean) -> Unit,
	onRetentionDays: (Int) -> Unit,
	onRetry: () -> Unit,
	onDelete: () -> Unit,
	onAppMode: (String, NotificationCaptureMode) -> Unit,
	onChannelMode: (MirrorDb.PhoneNotificationSource, NotificationCaptureMode) -> Unit,
	onDismiss: () -> Unit,
) {
	var retentionMenu by remember { mutableStateOf(false) }
	var confirmDelete by remember { mutableStateOf(false) }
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
				item { SettingSwitch("Capture notifications", preferences.enabled, onEnabled) }
				item { SettingSwitch("Sensitive messages and calls", preferences.includeSensitive, onSensitive) }
				item { SettingSwitch("Ongoing notifications", preferences.includeOngoing, onOngoing) }
				item { SettingSwitch("Android system sources", preferences.includeSystem, onSystem) }
				item {
					Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
						Text("Keep history", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
						TextButton(onClick = { retentionMenu = true }) { Text("${preferences.retentionDays} days") }
						DropdownMenu(expanded = retentionMenu, onDismissRequest = { retentionMenu = false }) {
							listOf(7, 30, 90, 365).forEach { days ->
								DropdownMenuItem(
									text = { Text("$days days") },
									onClick = { retentionMenu = false; onRetentionDays(days) },
								)
							}
						}
					}
				}
				if (status.failed > 0) item { TextButton(onClick = onRetry) { Text("Retry failed") } }
				item { TextButton(onClick = { confirmDelete = true }) { Text("Delete history") } }
				item {
					Text(
						"Turning capture off or revoking Android access stops new collection. Existing history remains until its retention period ends or you delete it. A source set to Include overrides category filters.",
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
								onMode = { onAppMode(packageName, it) },
							)
						}
						items(appSources, key = { "channel:${it.packageName}:${it.channelId}:$rulesVersion" }) { source ->
							RuleRow(
								name = source.channelName ?: source.channelId,
								detail = "Channel",
								mode = channelMode(source),
								onMode = { onChannelMode(source, it) },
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
			text = { Text("This deletes notification history from this phone and Clara. It does not dismiss notifications in Android.") },
			confirmButton = {
				TextButton(onClick = { confirmDelete = false; onDelete() }) { Text("Delete on phone and Clara") }
			},
			dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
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
	onChecked: (Boolean) -> Unit,
) {
	Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
		Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
		Switch(checked = checked, onCheckedChange = onChecked)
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
private fun AccessRow(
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
