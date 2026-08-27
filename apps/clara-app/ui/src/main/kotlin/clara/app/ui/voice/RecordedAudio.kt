package clara.app.ui.voice

import java.io.File

/** Private audio which can be reviewed with Clara's shared playback controls. */
interface RecordedAudio {
	val id: String
	val file: File
	val durationMs: Long
}
