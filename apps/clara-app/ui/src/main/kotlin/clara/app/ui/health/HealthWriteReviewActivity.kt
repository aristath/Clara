package clara.app.ui.health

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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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
import androidx.lifecycle.lifecycleScope
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.health.PhoneHealthAccess
import clara.app.system.health.PhoneHealthAvailability
import clara.app.system.health.PhoneHealthCatalog
import clara.app.system.health.PhoneHealthWriteCoordinator
import clara.app.system.health.PhoneHealthWriteRequest
import clara.app.system.health.PhoneHealthWriteResult
import clara.app.system.sync.MirrorDb
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.design.ClaraTheme
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

internal sealed interface HealthWriteReviewUiState {
	data object Loading : HealthWriteReviewUiState

	data class Ready(
		val request: PhoneHealthWriteRequest,
		val fingerprint: String,
		val label: String,
		val blockedReason: String? = null,
	) : HealthWriteReviewUiState

	data class Unavailable(val message: String) : HealthWriteReviewUiState
}

class HealthWriteReviewActivity : FragmentActivity() {
	private var state: HealthWriteReviewUiState by mutableStateOf(HealthWriteReviewUiState.Loading)
	private var feedback: String? by mutableStateOf(null)
	private var executing: Boolean by mutableStateOf(false)
	private lateinit var commandId: String

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		commandId =
			intent
				?.takeIf { it.action == PhoneDeviceCommands.ACTION_APPROVE }
				?.getStringExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID)
				?.trim()
				.orEmpty()
		setContent {
			ClaraTheme(ClaraPalettePreference.load(this@HealthWriteReviewActivity)) {
				Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
					HealthWriteReviewScreen(
						state = state,
						feedback = feedback,
						executing = executing,
						onClose = ::finish,
						onDecline = {
							if (PhoneHealthWriteCoordinator.denyReviewed(this, commandId)) finish()
							else feedback = "This request is no longer pending."
						},
						onConfirm = ::requestBiometric,
					)
				}
			}
		}
		reloadReview()
	}

	override fun onResume() {
		super.onResume()
		if (::commandId.isInitialized && !executing) reloadReview()
	}

	private fun reloadReview() {
		lifecycleScope.launch { state = loadHealthWriteReview(this@HealthWriteReviewActivity, commandId) }
	}

	private fun requestBiometric() {
		val ready = state as? HealthWriteReviewUiState.Ready ?: return
		if (ready.blockedReason != null || executing) return
		val authenticators = BiometricManager.Authenticators.BIOMETRIC_STRONG
		if (BiometricManager.from(this).canAuthenticate(authenticators) != BiometricManager.BIOMETRIC_SUCCESS) {
			feedback = "Enroll a strong biometric in Android before Clara can add health records."
			return
		}
		val prompt =
			BiometricPrompt(
				this,
				ContextCompat.getMainExecutor(this),
				object : BiometricPrompt.AuthenticationCallback() {
					override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
						execute(ready.fingerprint, System.currentTimeMillis())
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
				.setTitle("Add ${ready.label}")
				.setSubtitle("Confirm this Health Connect record")
				.setAllowedAuthenticators(authenticators)
				.setNegativeButtonText("Cancel")
				.build(),
		)
	}

	private fun execute(
		fingerprint: String,
		confirmedAt: Long,
	) {
		executing = true
		feedback = null
		lifecycleScope.launch {
			when (
				val result =
					PhoneHealthWriteCoordinator.executeReviewed(
						this@HealthWriteReviewActivity,
						commandId,
						fingerprint,
						confirmedAt,
					)
			) {
				is PhoneHealthWriteResult.Executed -> finish()
				is PhoneHealthWriteResult.Blocked -> {
					executing = false
					feedback = result.message
					reloadReview()
				}
			}
		}
	}
}

internal suspend fun loadHealthWriteReview(
	context: Context,
	commandId: String,
	now: Long = System.currentTimeMillis(),
): HealthWriteReviewUiState {
	if (commandId.isBlank()) return HealthWriteReviewUiState.Unavailable("This health record request is invalid.")
	val envelope = PhoneHealthWriteCoordinator.command(context, commandId)
		?: return HealthWriteReviewUiState.Unavailable("This health record request is no longer available.")
	val command = envelope.command
	val request = command.healthWrite
		?: return HealthWriteReviewUiState.Unavailable("This health record request is invalid.")
	if (command.kind != "health_write" || command.confirmationPolicy != "biometric") {
		return HealthWriteReviewUiState.Unavailable("This health record request is invalid.")
	}
	if (command.expiresAt <= now) return HealthWriteReviewUiState.Unavailable("This health record request expired. Ask Clara to prepare it again.")
	val pending = MirrorDb(context.applicationContext).use { it.phoneDeviceCommandDeliveries()[commandId]?.status == "awaiting" }
	if (!pending) return HealthWriteReviewUiState.Unavailable("This health record request was already handled.")
	val access = PhoneHealthAccess(context).state()
	val blocked =
		when {
			access.availability != PhoneHealthAvailability.AVAILABLE -> "Health Connect is unavailable on this phone."
			request.recordType !in access.effective.writeTypes -> "Writing this health record type is disabled in Clara."
			access.typeGrants[request.recordType]?.write != true -> "Android has not granted write access for this health record type."
			else -> null
		}
	return HealthWriteReviewUiState.Ready(
		request = request,
		fingerprint = envelope.fingerprint,
		label = PhoneHealthCatalog.require(request.recordType).label,
		blockedReason = blocked,
	)
}

@Composable
internal fun HealthWriteReviewScreen(
	state: HealthWriteReviewUiState,
	feedback: String? = null,
	executing: Boolean = false,
	onClose: () -> Unit,
	onDecline: () -> Unit,
	onConfirm: () -> Unit,
) {
	Column(Modifier.fillMaxSize().testTag("health-write-review")) {
		Row(
			Modifier.fillMaxWidth().padding(start = 8.dp, end = 16.dp, top = 10.dp, bottom = 6.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			IconButton(onClick = onClose) { Icon(Icons.Rounded.Close, contentDescription = "Close") }
			Text("Review health record", style = MaterialTheme.typography.titleLarge)
		}
		HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
		when (state) {
			HealthWriteReviewUiState.Loading ->
				Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
					Text("Loading…", color = MaterialTheme.colorScheme.onSurfaceVariant)
				}

			is HealthWriteReviewUiState.Unavailable ->
				Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
					Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
						Text(state.message, style = MaterialTheme.typography.bodyLarge)
						TextButton(onClick = onClose) { Text("Close") }
					}
				}

			is HealthWriteReviewUiState.Ready -> {
				Column(
					Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 18.dp),
					verticalArrangement = Arrangement.spacedBy(18.dp),
				) {
					Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
						Text(state.label, style = MaterialTheme.typography.headlineSmall)
						Text(
							"Health Connect · strong biometric required",
							style = MaterialTheme.typography.bodyMedium,
							color = MaterialTheme.colorScheme.tertiary,
						)
					}
					ReviewValue("When", healthWriteTime(state.request))
					Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
						Text("Data", style = MaterialTheme.typography.labelLarge)
						Text(
							prettyHealthValues(state.request.values),
							style = MaterialTheme.typography.bodyMedium,
							fontFamily = FontFamily.Monospace,
							modifier = Modifier.testTag("health-write-values"),
						)
					}
					Text(
						"Clara will be recorded as the source. Nothing is written until you confirm.",
						style = MaterialTheme.typography.bodySmall,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					state.blockedReason?.let { Text(it, color = MaterialTheme.colorScheme.error) }
					feedback?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
				HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
				Row(
					Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
					horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End),
				) {
					TextButton(onClick = onDecline, enabled = !executing) { Text("Decline") }
					Button(onClick = onConfirm, enabled = state.blockedReason == null && !executing) {
						Text(if (executing) "Adding…" else "Confirm and add")
					}
				}
			}
		}
	}
}

@Composable
private fun ReviewValue(
	label: String,
	value: String,
) {
	Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
		Text(label, style = MaterialTheme.typography.labelLarge)
		Text(value, style = MaterialTheme.typography.bodyLarge)
	}
}

private fun healthWriteTime(request: PhoneHealthWriteRequest): String {
	val formatter = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT).withZone(ZoneId.systemDefault())
	return request.time?.let { formatter.format(Instant.ofEpochMilli(it)) }
		?: "${formatter.format(Instant.ofEpochMilli(checkNotNull(request.startTime)))} – ${formatter.format(Instant.ofEpochMilli(checkNotNull(request.endTime)))}"
}

private fun prettyHealthValues(values: JsonObject): String =
	Json { prettyPrint = true }.encodeToString(JsonObject.serializer(), values)
