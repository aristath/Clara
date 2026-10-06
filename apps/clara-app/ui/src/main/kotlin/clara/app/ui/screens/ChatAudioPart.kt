package clara.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Pause
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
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
import androidx.compose.ui.unit.dp
import clara.app.system.chat.ChatPart
import clara.app.system.data.ClaraRepository
import clara.app.system.files.DownloadedFile
import clara.app.system.files.RemoteFile
import clara.app.system.files.RemoteFileSource
import clara.app.ui.components.QuietCard
import clara.app.ui.files.ChatAttachmentUiActions
import clara.app.ui.voice.RecordedAudio
import clara.app.ui.voice.VoiceNotePlayer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
internal fun ChatAudioPart(
	repository: ClaraRepository,
	part: ChatPart.Audio,
	actions: ChatAttachmentUiActions,
	connected: Boolean,
	player: VoiceNotePlayer,
) {
	var download by remember(part.assetId) { mutableStateOf<DownloadedFile?>(null) }
	var loading by remember(part.assetId) { mutableStateOf(false) }
	var error by remember(part.assetId) { mutableStateOf<String?>(null) }
	var retry by remember(part.assetId) { mutableStateOf(0) }
	var transcriptVisible by remember(part.assetId) { mutableStateOf(false) }
	val playback by player.state.collectAsState()
	val current = playback.noteId == part.assetId
	LaunchedEffect(part.assetId, connected, retry) {
		if (download != null || !connected) return@LaunchedEffect
		loading = true
		error = null
		val result = withContext(Dispatchers.IO) { repository.download(RemoteFile(RemoteFileSource.ASSET, part.assetId)) }
		download = result.getOrNull()
		error = result.exceptionOrNull()?.let { "Couldn’t download audio. Try again." }
		loading = false
	}
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
			Row(verticalAlignment = Alignment.CenterVertically) {
				IconButton(
					enabled = download != null && !(current && playback.preparing),
					onClick = {
						download?.let { loaded ->
							player.toggle(object : RecordedAudio {
								override val id = part.assetId
								override val file = loaded.file
								override val durationMs = 0L
							})
						}
					},
				) {
					val playing = current && playback.playing
					Icon(if (playing) Icons.Outlined.Pause else Icons.Outlined.PlayArrow,
						contentDescription = "${if (playing) "Pause" else "Play"} ${part.filename}")
				}
				Text(if (loading) "Downloading audio…" else "Audio · ${part.filename}", style = MaterialTheme.typography.labelMedium)
			}
			if (current && playback.durationMs > 0) {
				Slider(value = playback.positionMs.toFloat().coerceIn(0f, playback.durationMs.toFloat()),
					onValueChange = { player.seekTo(it.toLong()) }, valueRange = 0f..playback.durationMs.toFloat())
			}
			val failure = error ?: playback.error.takeIf { current }
			if (failure != null) {
				Text(failure, color = MaterialTheme.colorScheme.error)
				if (download == null) TextButton(enabled = connected && !loading, onClick = { retry++ }) { Text("Retry audio") }
			} else if (!connected && download == null) Text("Connect to download audio", style = MaterialTheme.typography.bodySmall)
			Row {
				TextButton(enabled = download != null, onClick = { download?.let(actions::open) }) { Text("Open audio") }
				if (!part.transcript.isNullOrBlank()) TextButton(onClick = { transcriptVisible = !transcriptVisible }) { Text("Transcript") }
			}
			if (transcriptVisible) Text(part.transcript.orEmpty(), style = MaterialTheme.typography.bodyMedium)
		}
	}
}
