package clara.app.ui.calling

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import clara.app.system.device.PhoneCallExecutionResult
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.sync.MirrorDb
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.design.ClaraTheme

internal sealed interface CallReviewUiState {
	data object Loading : CallReviewUiState

	data class Ready(
		val phoneNumber: String,
		val fingerprint: String,
	) : CallReviewUiState

	data class Unavailable(val message: String) : CallReviewUiState
}

class CallReviewActivity : FragmentActivity() {
	private var state: CallReviewUiState by mutableStateOf(CallReviewUiState.Loading)
	private var feedback: String? by mutableStateOf(null)
	private var executing: Boolean by mutableStateOf(false)
	private var permissionSettingsRequired: Boolean by mutableStateOf(false)
	private lateinit var commandId: String

	private val permissionRequest =
		registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
			if (granted) {
				permissionSettingsRequired = false
				requestBiometric()
			} else {
				permissionSettingsRequired = !shouldShowRequestPermissionRationale(Manifest.permission.CALL_PHONE)
				feedback =
					if (permissionSettingsRequired) "Call permission is blocked in Android settings. Nothing was called."
					else "Call permission was not granted. Nothing was called. You can retry or decline this request."
			}
		}

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		commandId =
			intent
				?.takeIf { it.action == PhoneDeviceCommands.ACTION_APPROVE }
				?.getStringExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID)
				?.trim()
				.orEmpty()
		setContent {
			ClaraTheme(ClaraPalettePreference.load(this@CallReviewActivity)) {
				Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
					CallReviewScreen(
						state = state,
						feedback = feedback,
						executing = executing,
						permissionSettingsRequired = permissionSettingsRequired,
						onClose = ::finish,
						onDecline = {
							PhoneDeviceCommands.deny(this@CallReviewActivity, commandId)
							finish()
						},
						onConfirm = ::confirm,
						onOpenPermissionSettings = ::openPermissionSettings,
					)
				}
			}
		}
		reloadReview()
	}

	override fun onResume() {
		super.onResume()
		if (ContextCompat.checkSelfPermission(this, Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED) {
			if (permissionSettingsRequired) feedback = null
			permissionSettingsRequired = false
		}
		if (::commandId.isInitialized && !executing) reloadReview()
	}

	private fun reloadReview() {
		state = loadCallReview(this, commandId)
	}

	private fun confirm() {
		if (state !is CallReviewUiState.Ready || executing) return
		feedback = null
		if (ContextCompat.checkSelfPermission(this, Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED) {
			requestBiometric()
		} else {
			permissionRequest.launch(Manifest.permission.CALL_PHONE)
		}
	}

	private fun requestBiometric() {
		val ready = state as? CallReviewUiState.Ready ?: return
		if (executing) return
		val authenticators = BiometricManager.Authenticators.BIOMETRIC_STRONG
		if (BiometricManager.from(this).canAuthenticate(authenticators) != BiometricManager.BIOMETRIC_SUCCESS) {
			feedback = "Enroll a strong biometric in Android before Clara can place calls."
			return
		}
		val prompt =
			BiometricPrompt(
				this,
				ContextCompat.getMainExecutor(this),
				object : BiometricPrompt.AuthenticationCallback() {
					override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
						execute(ready.fingerprint)
					}

					override fun onAuthenticationError(
						errorCode: Int,
						errString: CharSequence,
					) {
						if (errorCode != BiometricPrompt.ERROR_NEGATIVE_BUTTON && errorCode != BiometricPrompt.ERROR_USER_CANCELED) {
							feedback = errString.toString()
						}
					}
				},
			)
		prompt.authenticate(
			BiometricPrompt.PromptInfo
				.Builder()
				.setTitle("Place call")
				.setSubtitle(ready.phoneNumber)
				.setAllowedAuthenticators(authenticators)
				.setNegativeButtonText("Cancel")
				.build(),
		)
	}

	private fun openPermissionSettings() {
		startActivity(
			Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)),
		)
	}

	private fun execute(fingerprint: String) {
		executing = true
		feedback = null
		when (val result = PhoneDeviceCommands.executeReviewedCall(this, commandId, fingerprint)) {
			PhoneCallExecutionResult.Executed -> finish()
			PhoneCallExecutionResult.PermissionRequired -> {
				executing = false
				feedback = "Call permission changed before execution. Nothing was called; confirm again to retry."
			}
			is PhoneCallExecutionResult.Blocked -> {
				executing = false
				feedback = result.message
				reloadReview()
			}
		}
	}
}

internal fun loadCallReview(
	context: Context,
	commandId: String,
	now: Long = System.currentTimeMillis(),
): CallReviewUiState {
	if (commandId.isBlank()) return CallReviewUiState.Unavailable("This call request is invalid.")
	return MirrorDb(context.applicationContext).use { db ->
		val envelope = PhoneDeviceCommands.envelope(db, commandId)
			?: return@use CallReviewUiState.Unavailable("This call request is no longer available.")
		val command = envelope.command
		if (command.kind != "call_place" || command.confirmationPolicy != "biometric") {
			return@use CallReviewUiState.Unavailable("This call request is invalid.")
		}
		if (command.expiresAt <= now) {
			return@use CallReviewUiState.Unavailable("This call request expired. Ask Clara to prepare it again.")
		}
		if (db.phoneDeviceCommandDeliveries()[commandId]?.status != "awaiting") {
			return@use CallReviewUiState.Unavailable("This call request was already handled.")
		}
		CallReviewUiState.Ready(checkNotNull(command.phoneNumber), envelope.fingerprint)
	}
}

@Composable
internal fun CallReviewScreen(
	state: CallReviewUiState,
	feedback: String? = null,
	executing: Boolean = false,
	permissionSettingsRequired: Boolean = false,
	onClose: () -> Unit,
	onDecline: () -> Unit,
	onConfirm: () -> Unit,
	onOpenPermissionSettings: () -> Unit = {},
) {
	Column(Modifier.fillMaxSize().testTag("call-review")) {
		Row(
			Modifier.fillMaxWidth().padding(start = 8.dp, end = 16.dp, top = 10.dp, bottom = 6.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			IconButton(onClick = onClose) { Icon(Icons.Rounded.Close, contentDescription = "Close") }
			Text("Review call", style = MaterialTheme.typography.titleLarge)
		}
		HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
		when (state) {
			CallReviewUiState.Loading ->
				Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
					Text("Loading…", color = MaterialTheme.colorScheme.onSurfaceVariant)
				}

			is CallReviewUiState.Unavailable ->
				Box(Modifier.fillMaxSize().padding(20.dp), contentAlignment = Alignment.Center) {
					Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
						Text(state.message, style = MaterialTheme.typography.bodyLarge)
						TextButton(onClick = onClose) { Text("Close") }
					}
				}

			is CallReviewUiState.Ready -> {
				Column(
					Modifier.weight(1f).padding(horizontal = 20.dp, vertical = 18.dp),
					verticalArrangement = Arrangement.spacedBy(12.dp),
				) {
					Text("Place call", style = MaterialTheme.typography.headlineSmall)
					Text(
						state.phoneNumber,
						style = MaterialTheme.typography.titleLarge,
						fontFamily = FontFamily.Monospace,
						modifier = Modifier.testTag("call-review-number"),
					)
					Text(
						"Android will start this call immediately after strong biometric confirmation. Clara does not become your dialer or read your call history.",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					feedback?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
				HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
				Row(
					Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
					horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End),
				) {
					TextButton(onClick = onDecline, enabled = !executing) { Text("Decline") }
					if (permissionSettingsRequired) {
						Button(onClick = onOpenPermissionSettings, enabled = !executing) { Text("Open permission settings") }
					} else {
						Button(onClick = onConfirm, enabled = !executing) {
							Text(if (executing) "Calling…" else "Authenticate and call")
						}
					}
				}
			}
		}
	}
}
