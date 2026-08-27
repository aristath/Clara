package clara.app.ui.accessibility

import android.content.Context
import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import clara.app.system.accessibility.AccessibilityAction
import clara.app.system.accessibility.AccessibilityAuthorityDecision
import clara.app.system.accessibility.AccessibilityExecutionCoordinator
import clara.app.system.accessibility.AccessibilityPolicyStore
import clara.app.system.accessibility.AccessibilityRisk
import clara.app.system.accessibility.AccessibilityStartResult
import clara.app.system.accessibility.AccessibilityStep
import clara.app.system.device.PhoneDeviceCommand
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.sync.MirrorDb
import clara.app.ui.assistant.assistantSettingsIntent
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.design.ClaraTheme

internal sealed interface AccessibilityReviewUiState {
	data class Ready(
		val command: PhoneDeviceCommand,
		val appLabels: Map<String, String>,
		val blockedReason: String? = null,
	) : AccessibilityReviewUiState

	data class Unavailable(val message: String) : AccessibilityReviewUiState
}

class AccessibilityReviewActivity : FragmentActivity() {
	private var state: AccessibilityReviewUiState by mutableStateOf(AccessibilityReviewUiState.Unavailable("Loading…"))
	private var feedback: String? by mutableStateOf(null)
	private lateinit var commandId: String

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		commandId =
			intent
				?.takeIf { it.action == PhoneDeviceCommands.ACTION_APPROVE }
				?.getStringExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID)
				?.trim()
				.orEmpty()
		reloadReview()
		setContent {
			ClaraTheme(ClaraPalettePreference.load(this@AccessibilityReviewActivity)) {
				Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
					AccessibilityReviewScreen(
						state = state,
						feedback = feedback,
						onClose = ::finish,
						onDecline = {
							if (AccessibilityExecutionCoordinator.denyReviewed(this, commandId)) finish() else refresh("This workflow is no longer pending.")
						},
						onConfirm = ::confirm,
						onOpenClaraSettings = { startActivity(assistantSettingsIntent(this)) },
						onOpenAndroidSettings = { startActivity(AccessibilityPolicyStore.settingsIntent(this)) },
					)
				}
			}
		}
	}

	override fun onResume() {
		super.onResume()
		if (::commandId.isInitialized) reloadReview()
	}

	private fun confirm() {
		val ready = state as? AccessibilityReviewUiState.Ready ?: return
		if (ready.blockedReason != null) return
		if (ready.command.accessibilityWorkflow?.risk == AccessibilityRisk.SENSITIVE) {
			requestBiometric(ready.command.accessibilityWorkflow?.userRequest.orEmpty())
		} else {
			startWorkflow(null)
		}
	}

	private fun requestBiometric(request: String) {
		val authenticators = BiometricManager.Authenticators.BIOMETRIC_STRONG
		if (BiometricManager.from(this).canAuthenticate(authenticators) != BiometricManager.BIOMETRIC_SUCCESS) {
			feedback = "A strong biometric must be enrolled in Android before Clara can perform this action."
			return
		}
		val prompt =
			BiometricPrompt(
				this,
				ContextCompat.getMainExecutor(this),
				object : BiometricPrompt.AuthenticationCallback() {
					override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
						startWorkflow(System.currentTimeMillis())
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
				.setTitle("Confirm Clara device control")
				.setSubtitle(request.take(120))
				.setAllowedAuthenticators(authenticators)
				.setNegativeButtonText("Cancel")
				.build(),
		)
	}

	private fun startWorkflow(biometricConfirmedAt: Long?) {
		when (val result = AccessibilityExecutionCoordinator.startReviewed(this, commandId, biometricConfirmedAt)) {
			AccessibilityStartResult.Started -> finish()
			is AccessibilityStartResult.Blocked -> refresh(result.message)
		}
	}

	private fun refresh(message: String?) {
		feedback = message
		reloadReview()
	}

	private fun reloadReview() {
		val loaded = loadAccessibilityReview(this, commandId)
		state =
			if (loaded is AccessibilityReviewUiState.Ready && !AccessibilityExecutionCoordinator.recordReviewed(this, commandId)) {
				AccessibilityReviewUiState.Unavailable("This request changed after it was first reviewed and cannot be run. Ask Clara to prepare a new request.")
			} else {
				loaded
			}
	}
}

internal fun loadAccessibilityReview(
	context: Context,
	commandId: String,
	now: Long = System.currentTimeMillis(),
): AccessibilityReviewUiState {
	if (commandId.isBlank()) return AccessibilityReviewUiState.Unavailable("This device-control request is invalid.")
	val envelope = AccessibilityExecutionCoordinator.command(context, commandId)
		?: return AccessibilityReviewUiState.Unavailable("This device-control request is no longer available.")
	val command = envelope.command
	val workflow = command.accessibilityWorkflow
		?: return AccessibilityReviewUiState.Unavailable("This device-control request is invalid.")
	if (command.expiresAt <= now) return AccessibilityReviewUiState.Unavailable("This device-control request expired. Ask Clara to prepare it again.")
	val pending = MirrorDb(context.applicationContext).use { it.phoneDeviceCommandDeliveries()[commandId]?.status == "awaiting" }
	if (!pending) return AccessibilityReviewUiState.Unavailable("This device-control request was already handled.")
	val policy = AccessibilityPolicyStore(context)
	val blocked =
		when (val decision = policy.decision(workflow)) {
			AccessibilityAuthorityDecision.Allowed -> null
			is AccessibilityAuthorityDecision.Blocked -> decision.reason
		}
	return AccessibilityReviewUiState.Ready(
		command = command,
		appLabels = workflow.allowedPackages.associateWith(policy::appLabel),
		blockedReason = blocked,
	)
}

@Composable
internal fun AccessibilityReviewScreen(
	state: AccessibilityReviewUiState,
	feedback: String? = null,
	onClose: () -> Unit,
	onDecline: () -> Unit,
	onConfirm: () -> Unit,
	onOpenClaraSettings: () -> Unit,
	onOpenAndroidSettings: () -> Unit,
) {
	Column(Modifier.fillMaxSize().testTag("accessibility-review")) {
		Row(
			Modifier.fillMaxWidth().padding(start = 8.dp, end = 16.dp, top = 10.dp, bottom = 6.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			IconButton(onClick = onClose) {
				Icon(Icons.Rounded.Close, contentDescription = "Close")
			}
			Text("Review device control", style = MaterialTheme.typography.titleLarge)
		}
		HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
		when (state) {
			is AccessibilityReviewUiState.Unavailable ->
				Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
					Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
						Text(state.message, style = MaterialTheme.typography.bodyLarge)
						TextButton(onClick = onClose) { Text("Close") }
					}
				}

			is AccessibilityReviewUiState.Ready -> {
				val workflow = checkNotNull(state.command.accessibilityWorkflow)
				Column(
					Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 18.dp),
				) {
					Text(workflow.userRequest, style = MaterialTheme.typography.headlineSmall)
					Spacer(Modifier.height(8.dp))
					Text(
						if (workflow.risk == AccessibilityRisk.SENSITIVE) "Sensitive action · biometric confirmation required" else "Clara will act only after you tap Run",
						style = MaterialTheme.typography.bodyMedium,
						color = if (workflow.risk == AccessibilityRisk.SENSITIVE) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.onSurfaceVariant,
					)
					Spacer(Modifier.height(22.dp))
					Text("Apps", style = MaterialTheme.typography.labelLarge)
					Text(
						workflow.allowedPackages.joinToString { state.appLabels[it] ?: it },
						style = MaterialTheme.typography.bodyLarge,
					)
					Spacer(Modifier.height(22.dp))
					Text("Steps", style = MaterialTheme.typography.labelLarge)
					workflow.steps.forEachIndexed { index, step ->
						ReviewStep(index + 1, step, state.appLabels[step.packageName] ?: step.packageName)
					}
					state.blockedReason?.let {
						Spacer(Modifier.height(18.dp))
						Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
					}
					feedback?.let {
						Spacer(Modifier.height(10.dp))
						Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
					}
				}
				HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
				if (state.blockedReason == null) {
					Row(
						Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
						horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End),
					) {
						TextButton(onClick = onDecline) { Text("Decline") }
						Button(onClick = onConfirm) {
							Text(if (workflow.risk == AccessibilityRisk.SENSITIVE) "Confirm and run" else "Run")
						}
					}
				} else {
					Row(
						Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
						horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
					) {
						TextButton(onClick = onDecline) { Text("Decline") }
						TextButton(onClick = onOpenClaraSettings) { Text("Phone access") }
						OutlinedButton(onClick = onOpenAndroidSettings) { Text("Android settings") }
					}
				}
			}
		}
	}
}

@Composable
private fun ReviewStep(
	number: Int,
	step: AccessibilityStep,
	appLabel: String,
) {
	Row(Modifier.fillMaxWidth().padding(vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
		Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) {
			Text(number.toString(), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
		}
		Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
			Text(step.reviewDescription(), style = MaterialTheme.typography.bodyLarge)
			Text(appLabel, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
	}
	HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
}

internal fun AccessibilityStep.reviewDescription(): String {
	val control = selector?.text ?: selector?.contentDescription ?: selector?.viewId?.substringAfterLast('/') ?: "reviewed control"
	return when (action) {
		AccessibilityAction.LAUNCH -> "Open app"
		AccessibilityAction.CLICK -> "Tap “${control.take(120)}”"
		AccessibilityAction.LONG_CLICK -> "Touch and hold “${control.take(120)}”"
		AccessibilityAction.SET_TEXT -> "Enter “${text.orEmpty().take(160)}”"
		AccessibilityAction.SCROLL -> "Scroll ${direction?.name?.lowercase()?.replace('_', ' ') ?: "the reviewed area"}"
		AccessibilityAction.GESTURE -> gesture?.name?.lowercase()?.replace('_', ' ')?.replaceFirstChar(Char::uppercase) ?: "Perform reviewed gesture"
		AccessibilityAction.GLOBAL_ACTION -> globalAction?.name?.lowercase()?.replace('_', ' ')?.replaceFirstChar(Char::uppercase) ?: "Use Android navigation"
		AccessibilityAction.WAIT -> "Wait for “${control.take(120)}”"
	}
}
