package clara.app.ui.voice

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.ui.design.ClaraTheme
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Rule
import org.junit.Test
import java.io.File

class VoiceNoteUiInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun recordingStripExposesPauseResumeFinishAndDiscardWithoutExtraChrome() {
		val state = VoiceNoteState.Recording("note", 400, paused = false, amplitude = .7f)
		val player = FakePlayer()
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				VoiceNoteComposerStrip(
					state = state,
					player = player,
					onPause = { actions += "pause" },
					onResume = { actions += "resume" },
					onFinish = { actions += "finish" },
					onAdd = {},
					onDiscard = { actions += "discard" },
					addEnabled = true,
				)
			}
		}

		compose.onNodeWithContentDescription("Recording level").assertIsDisplayed()
		compose.onNodeWithContentDescription("Pause voice note").performClick()
		compose.onNodeWithContentDescription("Finish voice note").assertIsNotEnabled()
		compose.onNodeWithContentDescription("Discard voice note").performClick()
		compose.runOnIdle { assertEquals(listOf("pause", "discard"), actions) }
	}

	@Test
	fun readyStripSupportsActualPreviewControlsBeforeAdding() {
		val file = File.createTempFile("voice-ui", ".m4a").apply { writeBytes(ByteArray(2_048)) }
		val note = VoiceNote("note", file, "Voice note.m4a", "audio/mp4", 1, 12_000, file.length())
		val player = FakePlayer()
		var added: VoiceNote? = null
		compose.setContent {
			ClaraTheme {
				VoiceNoteComposerStrip(
					state = VoiceNoteState.Ready(note),
					player = player,
					onPause = {},
					onResume = {},
					onFinish = {},
					onAdd = { added = it },
					onDiscard = {},
					addEnabled = true,
				)
			}
		}

		compose.onNodeWithText("Voice note").assertIsDisplayed()
		compose.onNodeWithText("0:12 · 2.0 KB").assertIsDisplayed()
		compose.onNodeWithContentDescription("Play voice note preview").performClick()
		compose.onNodeWithContentDescription("Pause voice note preview").assertIsDisplayed()
		compose.onNodeWithText("Add").assertIsEnabled().performClick()
		compose.runOnIdle { assertSame(note, added) }
		file.delete()
	}

	private class FakePlayer : VoiceNotePlayer {
		private val mutableState = MutableStateFlow(VoiceNotePlaybackState())
		override val state: StateFlow<VoiceNotePlaybackState> = mutableState

		override fun toggle(audio: RecordedAudio) {
			mutableState.value =
				mutableState.value.copy(
					noteId = audio.id,
					playing = !mutableState.value.playing,
					durationMs = audio.durationMs,
				)
		}

		override fun seekTo(positionMs: Long) {
			mutableState.value = mutableState.value.copy(positionMs = positionMs)
		}

		override fun stop() {
			mutableState.value = VoiceNotePlaybackState()
		}

		override fun close() = Unit
	}
}
