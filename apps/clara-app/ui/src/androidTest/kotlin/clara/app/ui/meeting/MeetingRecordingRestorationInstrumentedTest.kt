package clara.app.ui.meeting

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import clara.app.ui.design.ClaraTheme
import clara.app.ui.voice.RecordedAudio
import clara.app.ui.voice.VoiceNotePlaybackState
import clara.app.ui.voice.VoiceNotePlayer
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

class MeetingRecordingRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun encryptedReviewTitleDraftIncludingBlankSurvivesRepeatedRestoration() = runComposeUiTest {
		val file = File.createTempFile("meeting-title-restoration", ".m4a").apply { writeBytes(ByteArray(16)) }
		val recording = MeetingRecording("meeting-id", file, "Original", "Original.m4a", "audio/mp4", 1, 5_000, file.length())
		var storedDraft = "Recovered title"
		val restoration = StateRestorationTester(this)
		restoration.setContent {
			ClaraTheme {
				MeetingRecordingComposerStrip(
					state = MeetingRecordingState.Ready(recording),
					player = RestorationPlayer(),
					onPause = {},
					onResume = {},
					onFinish = {},
					onRetry = {},
					onRename = { _, _ -> },
					titleDraft = storedDraft,
					onTitleDraftChanged = { _, title -> storedDraft = title; true },
					onAdd = { _, _ -> },
					onDiscard = {},
					addEnabled = true,
				)
			}
		}

		onNodeWithContentDescription("Meeting title").assertTextEquals("Recovered title")
		onNodeWithContentDescription("Meeting title").performTextReplacement("Latest title")
		runOnIdle { assertEquals("Latest title", storedDraft) }
		restoration.emulateSaveAndRestore()

		onNodeWithContentDescription("Meeting title").assertTextEquals("Latest title")
		onNodeWithContentDescription("Meeting title").performTextReplacement("")
		runOnIdle { assertEquals("", storedDraft) }
		restoration.emulateSaveAndRestore()

		onNodeWithContentDescription("Meeting title").assertTextEquals("")
		file.delete()
	}

	private class RestorationPlayer : VoiceNotePlayer {
		private val mutableState = MutableStateFlow(VoiceNotePlaybackState())
		override val state: StateFlow<VoiceNotePlaybackState> = mutableState
		override fun toggle(audio: RecordedAudio) = Unit
		override fun seekTo(positionMs: Long) = Unit
		override fun stop() = Unit
		override fun close() = Unit
	}
}
