package clara.app.ui.screens

import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ScreenShare
import androidx.compose.material.icons.automirrored.outlined.TextSnippet
import androidx.compose.material.icons.outlined.CameraAlt
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Groups
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import clara.app.ui.QrScannerView
import clara.app.ui.files.TextContextReview

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AttachmentSourceSheet(
	onDismiss: () -> Unit,
	onTakePhoto: () -> Unit,
	onScanDocument: () -> Unit,
	onScanQr: () -> Unit,
	onReadText: () -> Unit,
	onRecordVoiceNote: () -> Unit,
	onRecordMeeting: () -> Unit,
	onRecordScreen: () -> Unit,
	onChooseFiles: () -> Unit,
) {
	ModalBottomSheet(onDismissRequest = onDismiss) {
		Column(
			Modifier
				.fillMaxWidth()
				.verticalScroll(rememberScrollState())
				.navigationBarsPadding()
				.padding(bottom = 8.dp),
		) {
			Text(
				"Add to chat",
				style = MaterialTheme.typography.titleMedium,
				modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
			)
			AttachmentSourceRow(Icons.Outlined.CameraAlt, "Take photo", onTakePhoto)
			AttachmentSourceRow(Icons.Outlined.Description, "Scan document", onScanDocument)
			AttachmentSourceRow(Icons.Outlined.QrCodeScanner, "Scan QR code", onScanQr)
			AttachmentSourceRow(Icons.AutoMirrored.Outlined.TextSnippet, "Read text from image", onReadText)
			AttachmentSourceRow(Icons.Outlined.Mic, "Record voice note", onRecordVoiceNote)
			AttachmentSourceRow(Icons.Outlined.Groups, "Record meeting", onRecordMeeting)
			AttachmentSourceRow(Icons.AutoMirrored.Outlined.ScreenShare, "Record screen", onRecordScreen)
			AttachmentSourceRow(Icons.Outlined.FolderOpen, "Choose files", onChooseFiles)
		}
	}
}

@Composable
private fun AttachmentSourceRow(
	icon: ImageVector,
	label: String,
	onClick: () -> Unit,
) {
	Row(
		Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 20.dp, vertical = 8.dp),
		horizontalArrangement = Arrangement.spacedBy(16.dp),
		verticalAlignment = Alignment.CenterVertically,
	) {
		Icon(icon, contentDescription = null, modifier = Modifier.size(22.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
		Text(label, style = MaterialTheme.typography.bodyLarge)
	}
}

@Composable
internal fun TextContextReviewDialog(
	review: TextContextReview,
	text: String,
	onTextChanged: (String) -> Unit,
	onAdd: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text(review.title) },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text(
					"Review this untrusted content before adding it to your message.",
					style = MaterialTheme.typography.bodyMedium,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
				OutlinedTextField(
					value = text,
					onValueChange = onTextChanged,
					modifier = Modifier.fillMaxWidth(),
					minLines = 5,
					maxLines = 14,
					label = { Text(review.label) },
				)
				Text("${text.length} characters", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
		},
		confirmButton = { TextButton(onClick = onAdd, enabled = text.isNotBlank()) { Text("Add to chat") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Skip") } },
	)
}

@Composable
internal fun ChatQrScannerOverlay(
	onResult: (String) -> Unit,
	onError: (String) -> Unit,
	onCancel: () -> Unit,
) {
	Dialog(
		onDismissRequest = onCancel,
		properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
	) {
		Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
			Box(Modifier.fillMaxSize()) {
				QrScannerView(onResult = onResult, onCameraError = onError)
				Surface(
					color = MaterialTheme.colorScheme.background.copy(alpha = 0.88f),
					modifier = Modifier.fillMaxWidth().align(Alignment.TopCenter),
				) {
					Text(
						"Point the camera at a QR code",
						style = MaterialTheme.typography.bodyLarge,
						modifier = Modifier.padding(20.dp),
					)
				}
				OutlinedButton(onClick = onCancel, modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 28.dp)) {
					Text("Cancel")
				}
			}
		}
	}
}

@Composable
internal fun CaptureErrorDialog(
	message: String,
	offerSettings: Boolean,
	onOpenSettings: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Could not add content") },
		text = { Text(message) },
		confirmButton = {
			if (offerSettings) TextButton(onClick = onOpenSettings) { Text("Open settings") }
			else TextButton(onClick = onDismiss) { Text("Close") }
		},
		dismissButton = if (offerSettings) ({ TextButton(onClick = onDismiss) { Text("Close") } }) else null,
	)
}
