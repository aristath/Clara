package clara.app.ui.screen

import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Pause
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import clara.app.ui.voice.formatVoiceNoteSize

@Composable
internal fun ScreenRecordingComposerStrip(
	state: ScreenRecordingState,
	onPause: () -> Unit,
	onResume: () -> Unit,
	onFinish: () -> Unit,
	onPreview: (ScreenRecording) -> Unit,
	onAdd: (ScreenRecording) -> Unit,
	onDiscard: () -> Unit,
	addEnabled: Boolean,
) {
	Surface(
		color = MaterialTheme.colorScheme.surfaceVariant,
		shape = MaterialTheme.shapes.small,
		modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 4.dp),
	) {
		when (state) {
			is ScreenRecordingState.Recording ->
				Row(
					Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
					verticalAlignment = Alignment.CenterVertically,
					horizontalArrangement = Arrangement.spacedBy(6.dp),
				) {
					Icon(Icons.Outlined.Videocam, contentDescription = null, tint = MaterialTheme.colorScheme.error)
					Column(Modifier.weight(1f)) {
						Text("Screen recording", style = MaterialTheme.typography.bodyMedium)
						Text(
							"${ScreenRecordingService.formatDuration(state.elapsedMs)} · video only${if (state.paused) " · paused" else ""}",
							style = MaterialTheme.typography.labelSmall,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
					}
					IconButton(onClick = if (state.paused) onResume else onPause) {
						Icon(
							if (state.paused) Icons.Outlined.PlayArrow else Icons.Outlined.Pause,
							contentDescription = if (state.paused) "Resume screen recording" else "Pause screen recording",
						)
					}
					IconButton(onClick = onFinish, enabled = state.elapsedMs >= ScreenRecordingStore.MIN_DURATION_MS) {
						Icon(Icons.Outlined.Stop, contentDescription = "Finish screen recording")
					}
					IconButton(onClick = onDiscard) { Icon(Icons.Outlined.DeleteOutline, contentDescription = "Discard screen recording") }
				}
			is ScreenRecordingState.Ready ->
				Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp)) {
					Row(verticalAlignment = Alignment.CenterVertically) {
						Icon(Icons.Outlined.Videocam, contentDescription = null, modifier = Modifier.padding(horizontal = 8.dp))
						Column(Modifier.weight(1f)) {
							Text("Screen recording", style = MaterialTheme.typography.bodyMedium)
							Text(
								"${ScreenRecordingService.formatDuration(state.recording.durationMs)} · ${formatVoiceNoteSize(state.recording.sizeBytes)} · ${state.recording.width}×${state.recording.height}",
								style = MaterialTheme.typography.labelSmall,
								color = MaterialTheme.colorScheme.onSurfaceVariant,
							)
						}
						TextButton(onClick = { onPreview(state.recording) }) { Text("Preview") }
						TextButton(onClick = onDiscard) { Text("Discard") }
						TextButton(onClick = { onAdd(state.recording) }, enabled = addEnabled) { Text("Add") }
					}
					state.notice?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
				}
			is ScreenRecordingState.Failed -> NoticeStrip(state.message, onDiscard)
			is ScreenRecordingState.Idle -> state.notice?.let { NoticeStrip(it, onDiscard) }
		}
	}
}

@Composable
private fun NoticeStrip(
	message: String,
	onDismiss: () -> Unit,
) {
	Row(Modifier.fillMaxWidth().padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
		Text(message, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
		IconButton(onClick = onDismiss) { Icon(Icons.Outlined.Close, contentDescription = "Dismiss screen-recording message") }
	}
}

@Composable
internal fun ScreenRecordingPreviewDialog(
	recording: ScreenRecording,
	onDismiss: () -> Unit,
) {
	val videoView = remember(recording.id) { arrayOfNulls<VideoView>(1) }
	DisposableEffect(recording.id) {
		onDispose {
			videoView[0]?.stopPlayback()
			videoView[0] = null
		}
	}
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Screen recording") },
		text = {
			AndroidView(
				factory = { context ->
					VideoView(context).also { view ->
						videoView[0] = view
						view.setVideoPath(recording.file.absolutePath)
						view.setMediaController(MediaController(context).apply { setAnchorView(view) })
						view.setOnPreparedListener { player ->
							player.isLooping = false
							view.start()
						}
					}
				},
				modifier =
					Modifier
						.fillMaxWidth()
						.heightIn(max = 480.dp)
						.aspectRatio(recording.width.toFloat() / recording.height.toFloat()),
			)
		},
		confirmButton = { TextButton(onClick = onDismiss) { Text("Done") } },
	)
}
