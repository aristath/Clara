package clara.app.ui.files

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.FileUpload
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.files.PendingUpload
import clara.app.system.files.UploadPurpose
import clara.app.ui.components.QuietCard
import java.text.DecimalFormat

@Composable
fun UploadQueueCard(
	pending: PendingUpload,
	active: Boolean,
	sent: Long,
	total: Long,
	onRetry: () -> Unit,
	onDiscard: () -> Unit,
) {
	val transcribing = active && pending.transcribeAudio && total > 0 && sent >= total
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
			Row(verticalAlignment = Alignment.CenterVertically) {
				Icon(
					if (pending.transcribeAudio) Icons.Outlined.Mic else Icons.Outlined.FileUpload,
					contentDescription = null,
					tint = MaterialTheme.colorScheme.primary,
				)
				Column(Modifier.weight(1f).padding(start = 10.dp)) {
					Text(pending.filename, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
					Text(
						pending.path?.let { "@/$it" }
							?: if (pending.purpose == UploadPurpose.CHAT) "Waiting to attach to chat" else "Clara artifact library",
						style = MaterialTheme.typography.labelSmall,
						fontFamily = FontFamily.Monospace,
					)
				}
			}
			if (pending.discardPending) {
				Text(
					"Deletion could not finish. This private file is blocked from upload; retry deletion after freeing storage.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.error,
				)
			} else if (pending.cancelPending) {
				Text(
					"Cancellation is saved on this phone and will be confirmed through Tor before this file can upload.",
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			} else if (active) {
				if (transcribing) {
					LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
					Text("Transcribing on Clara…", style = MaterialTheme.typography.bodySmall)
				} else {
					val progress = if (total > 0) (sent.toFloat() / total.toFloat()).coerceIn(0f, 1f) else 0f
					LinearProgressIndicator(progress = { progress }, modifier = Modifier.fillMaxWidth())
					Text("${compactBytes(sent)} of ${compactBytes(total)}", style = MaterialTheme.typography.bodySmall)
				}
			}
			Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				if (!active && !pending.discardPending && !pending.cancelPending) Button(onClick = onRetry) { Text("Retry") }
				TextButton(onClick = onDiscard) {
					Text(
						when {
							pending.discardPending -> "Retry deletion"
							pending.cancelPending -> "Retry cancellation"
							active -> "Cancel"
							else -> "Discard"
						},
					)
				}
			}
		}
	}
}

private fun compactBytes(bytes: Long): String {
	if (bytes < 1024) return "$bytes B"
	val units = arrayOf("KB", "MB", "GB")
	var value = bytes.toDouble()
	var unit = -1
	while (value >= 1024 && unit < units.lastIndex) {
		value /= 1024
		unit += 1
	}
	return "${DecimalFormat("0.#").format(value)} ${units[unit]}"
}
