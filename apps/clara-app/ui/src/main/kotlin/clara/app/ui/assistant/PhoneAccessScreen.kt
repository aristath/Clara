package clara.app.ui.assistant

import android.Manifest
import android.app.role.RoleManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.provider.Settings
import android.speech.SpeechRecognizer
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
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

internal data class AssistantAccessState(
	val roleAvailable: Boolean,
	val roleHeld: Boolean,
	val microphoneGranted: Boolean,
	val onDeviceSpeechAvailable: Boolean = true,
)

internal class AndroidAssistantAccess(
	context: Context,
) {
	private val appContext = context.applicationContext
	private val roles = appContext.getSystemService(RoleManager::class.java)

	fun state(): AssistantAccessState =
		AssistantAccessState(
			roleAvailable = roles?.isRoleAvailable(RoleManager.ROLE_ASSISTANT) == true,
			roleHeld = roles?.isRoleHeld(RoleManager.ROLE_ASSISTANT) == true,
			microphoneGranted =
				ContextCompat.checkSelfPermission(appContext, Manifest.permission.RECORD_AUDIO) ==
					PackageManager.PERMISSION_GRANTED,
			onDeviceSpeechAvailable = SpeechRecognizer.isOnDeviceRecognitionAvailable(appContext),
		)

	fun requestRoleIntent(): Intent? =
		roles?.takeIf { it.isRoleAvailable(RoleManager.ROLE_ASSISTANT) }?.createRequestRoleIntent(RoleManager.ROLE_ASSISTANT)

	fun assistantSettingsIntent(): Intent = Intent(Settings.ACTION_VOICE_INPUT_SETTINGS)
}

@Composable
fun PhoneAccessPanel() {
	val context = LocalContext.current
	val lifecycleOwner = LocalLifecycleOwner.current
	val access = remember(context) { AndroidAssistantAccess(context) }
	var state by remember(access) { mutableStateOf(access.state()) }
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
	)
}

@Composable
internal fun PhoneAccessPanel(
	state: AssistantAccessState,
	onRequestAssistant: () -> Unit,
	onRequestMicrophone: () -> Unit,
	onOpenAssistantSettings: () -> Unit,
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
					state.roleHeld -> "Clara is the default"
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
		Text(
			"When invoked, Clara can receive the visible assist context Android provides. Password fields, blocked views, secure screens, and denied content are never bypassed.",
			style = MaterialTheme.typography.bodySmall,
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
	}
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
