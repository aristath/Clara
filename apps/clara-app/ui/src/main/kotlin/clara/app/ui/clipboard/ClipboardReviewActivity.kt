package clara.app.ui.clipboard

import android.content.Context
import android.os.Bundle
import androidx.activity.compose.setContent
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
import androidx.compose.foundation.text.selection.SelectionContainer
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
import androidx.fragment.app.FragmentActivity
import clara.app.system.clipboard.PhoneClipboardCoordinator
import clara.app.system.clipboard.PhoneClipboardExecutionResult
import clara.app.system.clipboard.PhoneClipboardPreviewResult
import clara.app.system.clipboard.PhoneClipboardSnapshot
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.sync.MirrorDb
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.design.ClaraTheme

internal sealed interface ClipboardReviewUiState {
	data object Loading : ClipboardReviewUiState

	data class AwaitingRead(
		val fingerprint: String,
		val feedback: String? = null,
	) : ClipboardReviewUiState

	data class ReadReady(
		val fingerprint: String,
		val snapshot: PhoneClipboardSnapshot,
	) : ClipboardReviewUiState

	data class WriteReady(
		val fingerprint: String,
		val text: String,
		val sensitive: Boolean,
	) : ClipboardReviewUiState

	data class Unavailable(val message: String) : ClipboardReviewUiState
}

class ClipboardReviewActivity : FragmentActivity() {
	private var state: ClipboardReviewUiState by mutableStateOf(ClipboardReviewUiState.Loading)
	private var revealed: Boolean by mutableStateOf(false)
	private var executing: Boolean by mutableStateOf(false)
	private var previewing = false
	private lateinit var commandId: String

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		commandId =
			intent
				?.takeIf { it.action == PhoneDeviceCommands.ACTION_APPROVE }
				?.getStringExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID)
				?.trim()
				.orEmpty()
		state = loadClipboardReview(this, commandId)
		setContent {
			ClaraTheme(ClaraPalettePreference.load(this@ClipboardReviewActivity)) {
				Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
					ClipboardReviewScreen(
						state = state,
						revealed = revealed,
						executing = executing,
						onClose = ::finish,
						onDecline = ::decline,
						onConfirm = ::confirm,
						onRetry = ::previewClipboard,
						onToggleReveal = { revealed = !revealed },
					)
				}
			}
		}
	}

	override fun onResume() {
		super.onResume()
		if (::commandId.isInitialized && !executing) refreshCommand()
	}

	override fun onWindowFocusChanged(hasFocus: Boolean) {
		super.onWindowFocusChanged(hasFocus)
		if (hasFocus && state is ClipboardReviewUiState.AwaitingRead) previewClipboard()
	}

	private fun refreshCommand() {
		val loaded = loadClipboardReview(this, commandId)
		val current = state
		state =
			when {
				current is ClipboardReviewUiState.ReadReady && loaded is ClipboardReviewUiState.AwaitingRead &&
					current.fingerprint == loaded.fingerprint -> current
				current is ClipboardReviewUiState.WriteReady && loaded is ClipboardReviewUiState.WriteReady &&
					current.fingerprint == loaded.fingerprint -> loaded
				else -> loaded
			}
	}

	private fun previewClipboard() {
		val awaiting = state as? ClipboardReviewUiState.AwaitingRead ?: return
		if (previewing || !hasWindowFocus()) return
		previewing = true
		state =
			when (val result = PhoneClipboardCoordinator.previewRead(this, commandId, awaiting.fingerprint)) {
				is PhoneClipboardPreviewResult.Ready -> ClipboardReviewUiState.ReadReady(awaiting.fingerprint, result.snapshot)
				is PhoneClipboardPreviewResult.Blocked -> awaiting.copy(feedback = result.message)
			}
		previewing = false
	}

	private fun decline() {
		if (PhoneClipboardCoordinator.denyReviewed(this, commandId)) finish()
		else state = ClipboardReviewUiState.Unavailable("This clipboard request is no longer pending.")
	}

	private fun confirm() {
		if (executing || !hasWindowFocus()) return
		executing = true
		val result =
			when (val ready = state) {
				is ClipboardReviewUiState.ReadReady ->
					PhoneClipboardCoordinator.shareReviewedRead(
						this,
						commandId,
						ready.fingerprint,
						ready.snapshot.text,
					)
				is ClipboardReviewUiState.WriteReady ->
					PhoneClipboardCoordinator.copyReviewedWrite(this, commandId, ready.fingerprint)
				else -> null
			}
		when (result) {
			PhoneClipboardExecutionResult.Executed -> finish()
			is PhoneClipboardExecutionResult.Blocked -> {
				executing = false
				state = ClipboardReviewUiState.Unavailable(result.message)
			}
			null -> executing = false
		}
	}
}

internal fun loadClipboardReview(
	context: Context,
	commandId: String,
	now: Long = System.currentTimeMillis(),
): ClipboardReviewUiState {
	if (commandId.isBlank()) return ClipboardReviewUiState.Unavailable("This clipboard request is invalid.")
	val envelope = PhoneClipboardCoordinator.command(context, commandId)
		?: return ClipboardReviewUiState.Unavailable("This clipboard request is no longer available.")
	val command = envelope.command
	if (command.kind != "clipboard_read" && command.kind != "clipboard_write") {
		return ClipboardReviewUiState.Unavailable("This clipboard request is invalid.")
	}
	if (command.confirmationPolicy != "always") {
		return ClipboardReviewUiState.Unavailable("This clipboard request has an invalid confirmation policy.")
	}
	if (command.expiresAt <= now) return ClipboardReviewUiState.Unavailable("This clipboard request expired. Ask Clara to prepare it again.")
	val pending = MirrorDb(context.applicationContext).use {
		it.phoneDeviceCommandDeliveries()[commandId]?.status == "awaiting"
	}
	if (!pending) return ClipboardReviewUiState.Unavailable("This clipboard request was already handled.")
	return if (command.kind == "clipboard_read") {
		ClipboardReviewUiState.AwaitingRead(envelope.fingerprint)
	} else {
		val text = command.clipboardText
		val sensitive = command.clipboardSensitive
		if (text == null || sensitive == null) ClipboardReviewUiState.Unavailable("This clipboard request is invalid.")
		else ClipboardReviewUiState.WriteReady(envelope.fingerprint, text, sensitive)
	}
}

@Composable
internal fun ClipboardReviewScreen(
	state: ClipboardReviewUiState,
	revealed: Boolean,
	executing: Boolean,
	onClose: () -> Unit,
	onDecline: () -> Unit,
	onConfirm: () -> Unit,
	onRetry: () -> Unit,
	onToggleReveal: () -> Unit,
) {
	Column(Modifier.fillMaxSize().testTag("clipboard-review")) {
		Row(
			Modifier.fillMaxWidth().padding(start = 8.dp, end = 16.dp, top = 10.dp, bottom = 6.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			IconButton(onClick = onClose) { Icon(Icons.Rounded.Close, contentDescription = "Close") }
			Text("Clipboard", style = MaterialTheme.typography.titleLarge)
		}
		HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
		when (state) {
			ClipboardReviewUiState.Loading ->
				Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
					Text("Loading…", color = MaterialTheme.colorScheme.onSurfaceVariant)
				}
			is ClipboardReviewUiState.Unavailable ->
				Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
					Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
						Text(state.message)
						Button(onClick = onClose) { Text("Close") }
					}
				}
			is ClipboardReviewUiState.AwaitingRead ->
				ClipboardReadWaiting(state.feedback, onDecline, onRetry)
			is ClipboardReviewUiState.ReadReady ->
				ClipboardContent(
					title = "Share this text with Clara?",
					text = state.snapshot.text,
					sensitive = state.snapshot.sensitive,
					revealed = revealed,
					executing = executing,
					confirmLabel = "Share with Clara",
					onDecline = onDecline,
					onConfirm = onConfirm,
					onToggleReveal = onToggleReveal,
				)
			is ClipboardReviewUiState.WriteReady ->
				ClipboardContent(
					title = "Copy this text to Android?",
					text = state.text,
					sensitive = state.sensitive,
					revealed = revealed,
					executing = executing,
					confirmLabel = "Copy",
					onDecline = onDecline,
					onConfirm = onConfirm,
					onToggleReveal = onToggleReveal,
				)
		}
	}
}

@Composable
private fun ClipboardReadWaiting(
	feedback: String?,
	onDecline: () -> Unit,
	onRetry: () -> Unit,
) {
	Column(
		Modifier.fillMaxSize().padding(horizontal = 24.dp, vertical = 20.dp),
		verticalArrangement = Arrangement.SpaceBetween,
	) {
		Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
			Text("Review phone clipboard", style = MaterialTheme.typography.headlineSmall)
			Text(
				"Clara reads the current text clipboard only while this screen is visible and focused. Nothing is shared until you confirm.",
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			feedback?.let { Text(it, color = MaterialTheme.colorScheme.error) }
		}
		Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
			TextButton(onClick = onDecline) { Text("Decline") }
			Button(onClick = onRetry) { Text("Read clipboard") }
		}
	}
}

@Composable
private fun ClipboardContent(
	title: String,
	text: String,
	sensitive: Boolean,
	revealed: Boolean,
	executing: Boolean,
	confirmLabel: String,
	onDecline: () -> Unit,
	onConfirm: () -> Unit,
	onToggleReveal: () -> Unit,
) {
	Column(
		Modifier.fillMaxSize().padding(horizontal = 24.dp, vertical = 20.dp),
		verticalArrangement = Arrangement.SpaceBetween,
	) {
		Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
			Text(title, style = MaterialTheme.typography.headlineSmall)
			Text(
				"${text.length} character${if (text.length == 1) "" else "s"}${if (sensitive) " · marked sensitive" else ""}",
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			if (sensitive && !revealed) {
				Text("Sensitive text is hidden until you choose to reveal it.")
				TextButton(onClick = onToggleReveal) { Text("Show text") }
			} else {
				SelectionContainer {
					Text(
						text,
						Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).testTag("clipboard-text"),
						fontFamily = FontFamily.Monospace,
					)
				}
				if (sensitive) TextButton(onClick = onToggleReveal) { Text("Hide text") }
			}
		}
		Spacer(Modifier.height(16.dp))
		Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
			TextButton(onClick = onDecline, enabled = !executing) { Text("Decline") }
			Button(onClick = onConfirm, enabled = !executing) { Text(if (executing) "Working…" else confirmLabel) }
		}
	}
}
