package clara.app.ui.meeting

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Groups
import androidx.compose.material.icons.outlined.Pause
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import clara.app.ui.voice.VoiceNotePlayer
import clara.app.ui.voice.VoiceNotePlaybackState
import kotlinx.coroutines.delay
import java.util.Locale

@Composable
internal fun MeetingConsentDialog(
	title: String,
	onTitleChanged: (String) -> Unit,
	onStart: () -> Unit,
	onDismiss: () -> Unit,
) {
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Record meeting") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
				OutlinedTextField(
					value = title,
					onValueChange = { if (it.length <= 120) onTitleChanged(it) },
					label = { Text("Title") },
					singleLine = true,
					modifier = Modifier.fillMaxWidth().testTag("meeting-consent-title"),
				)
				Text(
					"Clara records microphone audio only. Make sure everyone agrees before you start. Recording remains visible and controllable until you finish or discard it.",
					style = MaterialTheme.typography.bodyMedium,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		},
		confirmButton = { Button(onClick = onStart, enabled = title.isNotBlank()) { Text("Start recording") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
internal fun MeetingRecordingComposerStrip(
	state: MeetingRecordingState,
	player: VoiceNotePlayer,
	onPause: () -> Unit,
	onResume: () -> Unit,
	onFinish: () -> Unit,
	onRetry: () -> Unit,
	onRename: (MeetingRecording, String) -> Unit,
	titleDraft: String? = null,
	onTitleDraftChanged: (MeetingRecording, String) -> Boolean = { _, _ -> true },
	onAdd: (MeetingRecording, String) -> Unit,
	onDiscard: () -> Unit,
	addEnabled: Boolean,
) {
	val playback by player.state.collectAsState()
	Surface(
		color = MaterialTheme.colorScheme.surfaceVariant,
		shape = MaterialTheme.shapes.small,
		modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 4.dp),
	) {
		when (state) {
			is MeetingRecordingState.Recording -> MeetingRecordingStrip(state, onPause, onResume, onFinish, onDiscard)
			is MeetingRecordingState.Finalizing -> MeetingFinalizingStrip(state, onDiscard)
			is MeetingRecordingState.Ready ->
				MeetingReadyStrip(state, playback, player, onRename, titleDraft, onTitleDraftChanged, onAdd, onDiscard, addEnabled)
			is MeetingRecordingState.Failed -> MeetingFailureStrip(state, onRetry, onDiscard)
			is MeetingRecordingState.Idle -> state.notice?.let { MeetingNoticeStrip(it, onDiscard) }
		}
	}
}

@Composable
private fun MeetingRecordingStrip(
	state: MeetingRecordingState.Recording,
	onPause: () -> Unit,
	onResume: () -> Unit,
	onFinish: () -> Unit,
	onDiscard: () -> Unit,
) {
	Row(
		Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
		verticalAlignment = Alignment.CenterVertically,
		horizontalArrangement = Arrangement.spacedBy(6.dp),
	) {
		Icon(Icons.Outlined.Groups, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(20.dp))
		MeetingActivityMeter(state.amplitude, state.paused)
		Column(Modifier.weight(1f)) {
			Text(
				state.title,
				style = MaterialTheme.typography.labelLarge,
				maxLines = 1,
			)
			Text(
				buildString {
					append(MeetingRecordingService.formatDuration(state.elapsedMs))
					if (state.savedThroughMs > 0L) append(" · saved ${MeetingRecordingService.formatDuration(state.savedThroughMs)}")
				},
				style = MaterialTheme.typography.labelSmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
		}
		IconButton(
			onClick = if (state.paused) onResume else onPause,
			enabled = state.paused || state.elapsedMs - state.savedThroughMs >= MeetingRecordingStore.MIN_SEGMENT_MS,
		) {
			Icon(
				if (state.paused) Icons.Outlined.PlayArrow else Icons.Outlined.Pause,
				contentDescription = if (state.paused) "Resume meeting recording" else "Pause meeting recording",
			)
		}
		IconButton(onClick = onFinish, enabled = state.elapsedMs >= MeetingRecordingStore.MIN_DURATION_MS) {
			Icon(Icons.Outlined.Stop, contentDescription = "Finish meeting recording")
		}
		IconButton(onClick = onDiscard) { Icon(Icons.Outlined.DeleteOutline, contentDescription = "Discard meeting recording") }
	}
}

@Composable
private fun MeetingActivityMeter(amplitude: Float, paused: Boolean) {
	val color = MaterialTheme.colorScheme.primary
	Canvas(
		Modifier.width(42.dp).height(24.dp).semantics {
			contentDescription = if (paused) "Meeting recording paused" else "Meeting recording level"
		},
	) {
		val values = floatArrayOf(.3f, .7f, .45f, 1f, .55f, .8f)
		val step = size.width / values.size
		values.forEachIndexed { index, pattern ->
			val level = if (paused) .12f else (.12f + pattern * amplitude.coerceIn(.05f, 1f) * .88f)
			val half = size.height * level / 2f
			val x = step * index + step / 2f
			drawLine(color, Offset(x, size.height / 2f - half), Offset(x, size.height / 2f + half), 2.dp.toPx(), StrokeCap.Round)
		}
	}
}

@Composable
private fun MeetingFinalizingStrip(state: MeetingRecordingState.Finalizing, onDiscard: () -> Unit) {
	Row(
		Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
		verticalAlignment = Alignment.CenterVertically,
		horizontalArrangement = Arrangement.spacedBy(10.dp),
	) {
		CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
		Column(Modifier.weight(1f)) {
			Text("Finalizing ${state.title}", style = MaterialTheme.typography.labelLarge, maxLines = 1)
			Text(
				"Saved ${MeetingRecordingService.formatDuration(state.durationMs)} · joining checkpoints",
				style = MaterialTheme.typography.labelSmall,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
		}
		IconButton(onClick = onDiscard) { Icon(Icons.Outlined.DeleteOutline, contentDescription = "Discard meeting recording") }
	}
}

@Composable
private fun MeetingReadyStrip(
	state: MeetingRecordingState.Ready,
	playback: VoiceNotePlaybackState,
	player: VoiceNotePlayer,
	onRename: (MeetingRecording, String) -> Unit,
	titleDraft: String?,
	onTitleDraftChanged: (MeetingRecording, String) -> Boolean,
	onAdd: (MeetingRecording, String) -> Unit,
	onDiscard: () -> Unit,
	addEnabled: Boolean,
) {
	val recording = state.recording
	var title by remember(recording.id) { mutableStateOf(titleDraft ?: recording.title) }
	val currentPlayback = playback.noteId == recording.id
	LaunchedEffect(recording.id, title) {
		delay(400)
		if (title.isNotBlank() && title.trim() != recording.title) onRename(recording, title)
	}
	Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp)) {
		Row(verticalAlignment = Alignment.CenterVertically) {
			IconButton(onClick = { player.toggle(recording) }, enabled = !playback.preparing) {
				Icon(
					if (currentPlayback && playback.playing) Icons.Outlined.Pause else Icons.Outlined.PlayArrow,
					contentDescription = if (currentPlayback && playback.playing) "Pause meeting preview" else "Play meeting preview",
				)
			}
			Column(Modifier.weight(1f)) {
				BasicTextField(
					value = title,
					onValueChange = { next ->
						if (next.length <= 120) {
							if (onTitleDraftChanged(recording, next)) title = next
						}
					},
					singleLine = true,
					textStyle = MaterialTheme.typography.bodyMedium.copy(color = MaterialTheme.colorScheme.onSurface),
					cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
					modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Meeting title" },
				)
				Text(
					"${MeetingRecordingService.formatDuration(recording.durationMs)} · ${formatMeetingSize(recording.sizeBytes)}",
					style = MaterialTheme.typography.labelSmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
			IconButton(onClick = { player.stop(); onDiscard() }) {
				Icon(Icons.Outlined.DeleteOutline, contentDescription = "Discard meeting recording")
			}
		}
		val duration = if (currentPlayback) playback.durationMs.coerceAtLeast(recording.durationMs) else recording.durationMs
		val position = if (currentPlayback) playback.positionMs else 0L
		Slider(
			value = if (duration > 0L) position.toFloat().coerceIn(0f, duration.toFloat()) else 0f,
			onValueChange = { player.seekTo(it.toLong()) },
			valueRange = 0f..duration.coerceAtLeast(1L).toFloat(),
			enabled = currentPlayback && !playback.preparing && playback.error == null,
			modifier = Modifier.fillMaxWidth().height(24.dp),
		)
		Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
			TextButton(
				onClick = { player.stop(); onAdd(recording, title) },
				enabled = addEnabled && title.isNotBlank(),
			) { Text("Transcribe & add") }
		}
		state.notice?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
		if (currentPlayback) playback.error?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error) }
	}
}

@Composable
private fun MeetingFailureStrip(
	state: MeetingRecordingState.Failed,
	onRetry: () -> Unit,
	onDiscard: () -> Unit,
) {
	Row(Modifier.fillMaxWidth().padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
		Text(state.message, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
		if (state.recoverable) TextButton(onClick = onRetry) { Text("Recover") }
		IconButton(onClick = onDiscard) { Icon(Icons.Outlined.Close, contentDescription = "Discard meeting recording") }
	}
}

@Composable
private fun MeetingNoticeStrip(message: String, onDismiss: () -> Unit) {
	Row(Modifier.fillMaxWidth().padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
		Text(message, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
		IconButton(onClick = onDismiss) { Icon(Icons.Outlined.Close, contentDescription = "Dismiss meeting message") }
	}
}

private fun formatMeetingSize(bytes: Long): String =
	when {
		bytes < 1_024L -> "$bytes B"
		bytes < 1_024L * 1_024L -> String.format(Locale.ROOT, "%.1f KB", bytes / 1_024.0)
		else -> String.format(Locale.ROOT, "%.1f MB", bytes / (1_024.0 * 1_024.0))
	}
