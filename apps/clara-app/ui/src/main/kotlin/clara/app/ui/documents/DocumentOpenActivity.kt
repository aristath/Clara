package clara.app.ui.documents

import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.compose.material3.LinearProgressIndicator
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.lifecycleScope
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.files.PhoneDocumentCoordinator
import clara.app.system.files.PhoneDocumentDownloadResult
import clara.app.system.files.PhoneDocumentOpenResult
import clara.app.system.files.PreparedPhoneDocument
import clara.app.system.sync.MirrorDb
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.design.ClaraTheme
import clara.app.ui.files.VerifiedFileActions
import kotlinx.coroutines.launch

internal sealed interface DocumentOpenUiState {
	data object Loading : DocumentOpenUiState

	data class Review(
		val fingerprint: String,
		val source: String,
		val key: String,
		val error: String? = null,
	) : DocumentOpenUiState

	data class Ready(
		val fingerprint: String,
		val document: PreparedPhoneDocument,
	) : DocumentOpenUiState

	data class Unavailable(val message: String) : DocumentOpenUiState
}

class DocumentOpenActivity : FragmentActivity() {
	private var state: DocumentOpenUiState by mutableStateOf(DocumentOpenUiState.Loading)
	private var working: Boolean by mutableStateOf(false)
	private var privateConnectionUsed = false
	private lateinit var commandId: String

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		commandId =
			intent
				?.takeIf { it.action == PhoneDeviceCommands.ACTION_APPROVE }
				?.getStringExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID)
				?.trim()
				.orEmpty()
		state = loadDocumentReview(this, commandId)
		setContent {
			ClaraTheme(ClaraPalettePreference.load(this@DocumentOpenActivity)) {
				Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
					DocumentOpenScreen(
						state = state,
						working = working,
						onClose = ::finish,
						onDecline = ::decline,
						onDownload = ::download,
						onOpen = ::open,
					)
				}
			}
		}
	}

	override fun onResume() {
		super.onResume()
		if (::commandId.isInitialized && !working && state !is DocumentOpenUiState.Ready) state = loadDocumentReview(this, commandId)
	}

	override fun onDestroy() {
		if (isFinishing && privateConnectionUsed) PhoneDocumentCoordinator.releasePrivateConnection(this)
		super.onDestroy()
	}

	private fun decline() {
		if (PhoneDocumentCoordinator.denyReviewed(this, commandId)) finish()
		else state = DocumentOpenUiState.Unavailable("This document request is no longer pending.")
	}

	private fun download() {
		val review = state as? DocumentOpenUiState.Review ?: return
		if (working || !hasWindowFocus()) return
		working = true
		privateConnectionUsed = true
		lifecycleScope.launch {
			when (val result = PhoneDocumentCoordinator.downloadReviewed(this@DocumentOpenActivity, commandId, review.fingerprint)) {
				is PhoneDocumentDownloadResult.Ready -> state = DocumentOpenUiState.Ready(review.fingerprint, result.document)
				is PhoneDocumentDownloadResult.Blocked -> state = review.copy(error = result.message)
			}
			working = false
		}
	}

	private fun open() {
		val ready = state as? DocumentOpenUiState.Ready ?: return
		if (working || !hasWindowFocus()) return
		working = true
		when (
			val result = PhoneDocumentCoordinator.openReviewed(this, commandId, ready.fingerprint, ready.document) { download ->
				val view = VerifiedFileActions.openIntent(this, download)
				check(view.resolveActivity(packageManager) != null) { "No installed Android app can open this document type." }
				startActivity(Intent.createChooser(view, "Open document"))
			}
		) {
			PhoneDocumentOpenResult.Executed -> finish()
			is PhoneDocumentOpenResult.Blocked -> {
				working = false
				state = DocumentOpenUiState.Unavailable(result.message)
			}
		}
	}
}

internal fun loadDocumentReview(
	context: Context,
	commandId: String,
	now: Long = System.currentTimeMillis(),
): DocumentOpenUiState {
	if (commandId.isBlank()) return DocumentOpenUiState.Unavailable("This document request is invalid.")
	val envelope = PhoneDocumentCoordinator.command(context, commandId)
		?: return DocumentOpenUiState.Unavailable("This document request is no longer available.")
	val command = envelope.command
	if (
		command.kind != "document_open" || command.confirmationPolicy != "always" ||
		command.documentSource !in setOf("workspace", "asset") || command.documentKey.isNullOrBlank()
	) return DocumentOpenUiState.Unavailable("This document request is invalid.")
	if (command.expiresAt <= now) return DocumentOpenUiState.Unavailable("This document request expired. Ask Clara to prepare it again.")
	val pending = MirrorDb(context.applicationContext).use {
		it.phoneDeviceCommandDeliveries()[commandId]?.status == "awaiting"
	}
	if (!pending) return DocumentOpenUiState.Unavailable("This document request was already handled.")
	return DocumentOpenUiState.Review(envelope.fingerprint, checkNotNull(command.documentSource), checkNotNull(command.documentKey))
}

@Composable
internal fun DocumentOpenScreen(
	state: DocumentOpenUiState,
	working: Boolean,
	onClose: () -> Unit,
	onDecline: () -> Unit,
	onDownload: () -> Unit,
	onOpen: () -> Unit,
) {
	Column(Modifier.fillMaxSize().testTag("document-open-review")) {
		Row(
			Modifier.fillMaxWidth().padding(start = 8.dp, end = 16.dp, top = 10.dp, bottom = 6.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			IconButton(onClick = onClose) { Icon(Icons.Rounded.Close, contentDescription = "Close") }
			Text("Open document", style = MaterialTheme.typography.titleLarge)
		}
		HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
		when (state) {
			DocumentOpenUiState.Loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Text("Loading…") }
			is DocumentOpenUiState.Unavailable ->
				Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
					Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
						Text(state.message)
						Button(onClick = onClose) { Text("Close") }
					}
				}
			is DocumentOpenUiState.Review -> DocumentRequest(state, working, onDecline, onDownload)
			is DocumentOpenUiState.Ready -> VerifiedDocument(state, working, onDecline, onOpen)
		}
	}
}

@Composable
private fun DocumentRequest(
	state: DocumentOpenUiState.Review,
	working: Boolean,
	onDecline: () -> Unit,
	onDownload: () -> Unit,
) {
	ReviewBody {
		Text("Download from Clara?", style = MaterialTheme.typography.headlineSmall)
		Text(
			if (state.source == "workspace") "Clara workspace" else "Clara attachment",
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
		SelectionContainer { Text(state.key, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium) }
		Text(
			"Clara will transfer this file over Tor into private app storage. Nothing is opened or shared yet.",
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
		state.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
		if (working) LinearProgressIndicator(Modifier.fillMaxWidth())
		Spacer(Modifier.weight(1f))
		ActionRow(working, "Download securely", onDecline, onDownload)
	}
}

@Composable
private fun VerifiedDocument(
	state: DocumentOpenUiState.Ready,
	working: Boolean,
	onDecline: () -> Unit,
	onOpen: () -> Unit,
) {
	val file = state.document.download
	ReviewBody {
		Text("Ready to open", style = MaterialTheme.typography.headlineSmall)
		Text(file.displayName, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Medium)
		Text("${file.mimeType} · ${formatBytes(file.sizeBytes)}", color = MaterialTheme.colorScheme.onSurfaceVariant)
		Text("SHA-256 verified", color = MaterialTheme.colorScheme.primary)
		Text(
			"Android will receive temporary read-only access to this exact downloaded file.",
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
		Spacer(Modifier.weight(1f))
		ActionRow(working, "Open", onDecline, onOpen)
	}
}

@Composable
private fun ReviewBody(content: @Composable ColumnScope.() -> Unit) {
	Column(
		Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 20.dp),
		verticalArrangement = Arrangement.spacedBy(12.dp),
		content = content,
	)
}

@Composable
private fun ActionRow(
	working: Boolean,
	confirmLabel: String,
	onDecline: () -> Unit,
	onConfirm: () -> Unit,
) {
	Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
		TextButton(onClick = onDecline, enabled = !working) { Text("Decline") }
		Button(onClick = onConfirm, enabled = !working) { Text(confirmLabel) }
	}
}

internal fun formatBytes(bytes: Long): String =
	when {
		bytes < 1_024 -> "$bytes B"
		bytes < 1_048_576 -> "%.1f KB".format(bytes / 1_024.0)
		bytes < 1_073_741_824 -> "%.1f MB".format(bytes / 1_048_576.0)
		else -> "%.1f GB".format(bytes / 1_073_741_824.0)
	}
