package clara.app.ui.voice

import android.media.AudioAttributes
import android.media.MediaPlayer
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Pause
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.Locale

data class VoiceNotePlaybackState(
	val noteId: String? = null,
	val preparing: Boolean = false,
	val playing: Boolean = false,
	val positionMs: Long = 0L,
	val durationMs: Long = 0L,
	val error: String? = null,
)

interface VoiceNotePlayer : AutoCloseable {
	val state: StateFlow<VoiceNotePlaybackState>

	fun toggle(audio: RecordedAudio)

	fun seekTo(positionMs: Long)

	fun stop()
}

class AndroidVoiceNotePlayer : VoiceNotePlayer {
	private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
	private val mutableState = MutableStateFlow(VoiceNotePlaybackState())
	private var player: MediaPlayer? = null
	private var progressJob: Job? = null

	override val state: StateFlow<VoiceNotePlaybackState> = mutableState.asStateFlow()

	override fun toggle(audio: RecordedAudio) {
		val current = mutableState.value
		if (current.noteId != audio.id || player == null) {
			loadAndPlay(audio)
			return
		}
		if (current.preparing) return
		val media = player ?: return
		if (media.isPlaying) {
			media.pause()
			mutableState.value = current.copy(playing = false, positionMs = media.currentPosition.toLong())
			progressJob?.cancel()
		} else {
			if (media.currentPosition >= media.duration) media.seekTo(0)
			media.start()
			mutableState.value = current.copy(playing = true, error = null)
			startProgress()
		}
	}

	override fun seekTo(positionMs: Long) {
		val media = player ?: return
		if (mutableState.value.preparing) return
		val bounded = positionMs.coerceIn(0L, media.duration.toLong().coerceAtLeast(0L))
		media.seekTo(bounded, MediaPlayer.SEEK_CLOSEST)
		mutableState.value = mutableState.value.copy(positionMs = bounded)
	}

	override fun stop() {
		progressJob?.cancel()
		progressJob = null
		runCatching { player?.stop() }
		runCatching { player?.release() }
		player = null
		mutableState.value = VoiceNotePlaybackState()
	}

	private fun loadAndPlay(audio: RecordedAudio) {
		stop()
		if (!audio.file.isFile) {
			mutableState.value = VoiceNotePlaybackState(noteId = audio.id, error = "Recording is no longer available")
			return
		}
		mutableState.value = VoiceNotePlaybackState(noteId = audio.id, preparing = true, durationMs = audio.durationMs)
		try {
			player =
				MediaPlayer().apply {
					setAudioAttributes(
						AudioAttributes.Builder()
							.setUsage(AudioAttributes.USAGE_MEDIA)
							.setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
							.build(),
					)
					setDataSource(audio.file.absolutePath)
					setOnPreparedListener { prepared ->
						prepared.start()
						mutableState.value =
							VoiceNotePlaybackState(
								noteId = audio.id,
								playing = true,
								durationMs = prepared.duration.toLong().coerceAtLeast(audio.durationMs),
							)
						startProgress()
					}
					setOnCompletionListener { completed ->
						progressJob?.cancel()
						mutableState.value =
							mutableState.value.copy(
								playing = false,
								positionMs = completed.duration.toLong().coerceAtLeast(0L),
							)
					}
					setOnErrorListener { _, _, _ ->
						progressJob?.cancel()
						mutableState.value = mutableState.value.copy(preparing = false, playing = false, error = "Could not play this recording")
						true
					}
					prepareAsync()
				}
		} catch (_: Throwable) {
			stop()
			mutableState.value = VoiceNotePlaybackState(noteId = audio.id, error = "Could not play this recording")
		}
	}

	private fun startProgress() {
		progressJob?.cancel()
		progressJob =
			scope.launch {
				while (isActive) {
					delay(200)
					val media = player ?: break
					if (!runCatching { media.isPlaying }.getOrDefault(false)) break
					mutableState.value =
						mutableState.value.copy(
							positionMs = media.currentPosition.toLong(),
							durationMs = media.duration.toLong().coerceAtLeast(0L),
						)
				}
			}
	}

	override fun close() {
		stop()
		scope.cancel()
	}
}

@Composable
fun VoiceNoteComposerStrip(
	state: VoiceNoteState,
	player: VoiceNotePlayer,
	onPause: () -> Unit,
	onResume: () -> Unit,
	onFinish: () -> Unit,
	onAdd: (VoiceNote) -> Unit,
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
			is VoiceNoteState.Recording ->
				RecordingStrip(state, onPause, onResume, onFinish, onDiscard)
			is VoiceNoteState.Ready ->
				ReadyStrip(state, playback, player, onAdd, onDiscard, addEnabled)
			is VoiceNoteState.Failed -> NoticeStrip(state.message, onDiscard)
			is VoiceNoteState.Idle -> state.notice?.let { NoticeStrip(it, onDiscard) }
		}
	}
}

@Composable
private fun RecordingStrip(
	state: VoiceNoteState.Recording,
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
		Icon(Icons.Outlined.Mic, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(20.dp))
		VoiceActivityMeter(state.amplitude, state.paused)
		Text(
			VoiceNoteRecordingService.formatDuration(state.elapsedMs),
			style = MaterialTheme.typography.labelLarge,
			modifier = Modifier.weight(1f),
		)
		IconButton(onClick = if (state.paused) onResume else onPause) {
			Icon(
				if (state.paused) Icons.Outlined.PlayArrow else Icons.Outlined.Pause,
				contentDescription = if (state.paused) "Resume voice note" else "Pause voice note",
			)
		}
		IconButton(onClick = onFinish, enabled = state.elapsedMs >= VoiceNoteCaptureStore.MIN_DURATION_MS) {
			Icon(Icons.Outlined.Stop, contentDescription = "Finish voice note")
		}
		IconButton(onClick = onDiscard) { Icon(Icons.Outlined.DeleteOutline, contentDescription = "Discard voice note") }
	}
}

@Composable
private fun VoiceActivityMeter(
	amplitude: Float,
	paused: Boolean,
) {
	val color = MaterialTheme.colorScheme.primary
	Canvas(
		Modifier.width(62.dp).height(24.dp).semantics {
			contentDescription = if (paused) "Recording paused" else "Recording level"
		},
	) {
		val values = floatArrayOf(.22f, .5f, .78f, .38f, 1f, .62f, .3f, .7f, .44f)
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
private fun ReadyStrip(
	state: VoiceNoteState.Ready,
	playback: VoiceNotePlaybackState,
	player: VoiceNotePlayer,
	onAdd: (VoiceNote) -> Unit,
	onDiscard: () -> Unit,
	addEnabled: Boolean,
) {
	val note = state.note
	val currentPlayback = playback.noteId == note.id
	Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp)) {
		Row(verticalAlignment = Alignment.CenterVertically) {
			IconButton(onClick = { player.toggle(note) }, enabled = !playback.preparing) {
				Icon(
					if (currentPlayback && playback.playing) Icons.Outlined.Pause else Icons.Outlined.PlayArrow,
					contentDescription = if (currentPlayback && playback.playing) "Pause voice note preview" else "Play voice note preview",
				)
			}
			Column(Modifier.weight(1f)) {
				Text("Voice note", style = MaterialTheme.typography.bodyMedium)
				Text(
					"${VoiceNoteRecordingService.formatDuration(note.durationMs)} · ${formatVoiceNoteSize(note.sizeBytes)}",
					style = MaterialTheme.typography.labelSmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
			TextButton(onClick = { player.stop(); onDiscard() }) { Text("Discard") }
			TextButton(onClick = { player.stop(); onAdd(note) }, enabled = addEnabled) { Text("Add") }
		}
		val duration = if (currentPlayback) playback.durationMs.coerceAtLeast(note.durationMs) else note.durationMs
		val position = if (currentPlayback) playback.positionMs else 0L
		Slider(
			value = if (duration > 0L) position.toFloat().coerceIn(0f, duration.toFloat()) else 0f,
			onValueChange = { player.seekTo(it.toLong()) },
			valueRange = 0f..duration.coerceAtLeast(1L).toFloat(),
			enabled = currentPlayback && !playback.preparing && playback.error == null,
			modifier = Modifier.fillMaxWidth().height(24.dp),
		)
		state.notice?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
		if (currentPlayback) playback.error?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error) }
	}
}

@Composable
private fun NoticeStrip(
	message: String,
	onDismiss: () -> Unit,
) {
	Row(Modifier.fillMaxWidth().padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
		Text(message, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
		IconButton(onClick = onDismiss) { Icon(Icons.Outlined.Close, contentDescription = "Dismiss voice-note message") }
	}
}

internal fun formatVoiceNoteSize(bytes: Long): String =
	when {
		bytes < 1_024L -> "$bytes B"
		bytes < 1_024L * 1_024L -> String.format(Locale.ROOT, "%.1f KB", bytes / 1_024.0)
		else -> String.format(Locale.ROOT, "%.1f MB", bytes / (1_024.0 * 1_024.0))
	}

@Composable
fun rememberVoiceNotePlayer(provided: VoiceNotePlayer? = null): VoiceNotePlayer {
	val owned = remember { if (provided == null) AndroidVoiceNotePlayer() else null }
	val player = provided ?: checkNotNull(owned)
	DisposableEffect(player, owned) {
		onDispose { if (owned != null) player.close() }
	}
	return player
}
