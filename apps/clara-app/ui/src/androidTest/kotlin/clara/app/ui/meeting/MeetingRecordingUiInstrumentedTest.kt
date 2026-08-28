package clara.app.ui.meeting

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import clara.app.ui.design.ClaraTheme
import clara.app.ui.voice.RecordedAudio
import clara.app.ui.voice.VoiceNotePlaybackState
import clara.app.ui.voice.VoiceNotePlayer
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.io.File

class MeetingRecordingUiInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun consentNamesMicrophoneScopeAgreementAndExplicitStart() {
		var title = "Planning"
		var started = false
		compose.setContent {
			ClaraTheme {
				MeetingConsentDialog(
					title = title,
					onTitleChanged = { title = it },
					onStart = { started = true },
					onDismiss = {},
				)
			}
		}

		compose.onNodeWithText("Record meeting").assertIsDisplayed()
		compose.onNodeWithText("Clara records microphone audio only.", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Make sure everyone agrees", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Start recording").assertIsEnabled().performClick()
		compose.runOnIdle { assertEquals(true, started) }
	}

	@Test
	fun activeMeetingAlwaysShowsStateAndBoundedControls() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				MeetingRecordingComposerStrip(
					state = MeetingRecordingState.Recording("id", "Team sync", 400, false, .7f, 0),
					player = FakePlayer(),
					onPause = { actions += "pause" },
					onResume = { actions += "resume" },
					onFinish = { actions += "finish" },
					onRetry = {},
					onRename = { _, _ -> },
					onAdd = { _, _ -> },
					onDiscard = { actions += "discard" },
					addEnabled = true,
				)
			}
		}

		compose.onNodeWithText("Team sync").assertIsDisplayed()
		compose.onNodeWithContentDescription("Meeting recording level").assertIsDisplayed()
		compose.onNodeWithContentDescription("Pause meeting recording").assertIsEnabled().performClick()
		compose.onNodeWithContentDescription("Finish meeting recording").assertIsNotEnabled()
		compose.onNodeWithContentDescription("Discard meeting recording").performClick()
		compose.runOnIdle { assertEquals(listOf("pause", "discard"), actions) }
	}

	@Test
	fun reviewSupportsRenamePlaybackSeekAndTranscribeAdd() {
		val file = File.createTempFile("meeting-ui", ".m4a").apply { writeBytes(ByteArray(4_096)) }
		val recording = MeetingRecording("id", file, "Team sync", "Team sync.m4a", "audio/mp4", 1, 65_000, file.length())
		val player = FakePlayer()
		var added: MeetingRecording? = null
		var addedTitle: String? = null
		var draftedTitle: String? = null
		compose.setContent {
			ClaraTheme {
				MeetingRecordingComposerStrip(
					state = MeetingRecordingState.Ready(recording),
					player = player,
					onPause = {},
					onResume = {},
					onFinish = {},
					onRetry = {},
					onRename = { _, _ -> },
					onTitleDraftChanged = { _, title -> draftedTitle = title; true },
					onAdd = { item, title -> added = item; addedTitle = title },
					onDiscard = {},
					addEnabled = true,
				)
			}
		}

		compose.onNodeWithContentDescription("Meeting title").performTextReplacement("Decisions")
		compose.runOnIdle { assertEquals("Decisions", draftedTitle) }
		compose.onNodeWithText("1:05 · 4.0 KB").assertIsDisplayed()
		compose.onNodeWithContentDescription("Play meeting preview").performClick()
		compose.onNodeWithContentDescription("Pause meeting preview").assertIsDisplayed()
		compose.onNodeWithText("Transcribe & add").assertIsEnabled().performClick()
		compose.runOnIdle {
			assertSame(recording, added)
			assertEquals("Decisions", addedTitle)
		}
		file.delete()
	}

	@Test
	fun reviewTitleDoesNotAdvanceWhenItsDurableDraftIsRejected() {
		val file = File.createTempFile("meeting-ui-rejected", ".m4a").apply { writeBytes(ByteArray(64)) }
		val recording = MeetingRecording("rejected", file, "Durable title", "Durable title.m4a", "audio/mp4", 1, 5_000, file.length())
		var attempts = 0
		compose.setContent {
			ClaraTheme {
				MeetingRecordingComposerStrip(
					state = MeetingRecordingState.Ready(recording),
					player = FakePlayer(),
					onPause = {},
					onResume = {},
					onFinish = {},
					onRetry = {},
					onRename = { _, _ -> },
					onTitleDraftChanged = { _, _ -> attempts += 1; false },
					onAdd = { _, _ -> },
					onDiscard = {},
					addEnabled = true,
				)
			}
		}

		compose.onNodeWithContentDescription("Meeting title").performTextReplacement("Rejected title")
		compose.runOnIdle { assertTrue(attempts > 0) }
		compose.onNodeWithContentDescription("Meeting title").assertTextEquals("Durable title")
		file.delete()
	}

	@Test
	fun finalizationAndRecoveryFailureRemainVisibleAndControllable() {
		val actions = mutableListOf<String>()
		var state: MeetingRecordingState by mutableStateOf(MeetingRecordingState.Finalizing("id", "Research", 65_000))
		compose.setContent {
			ClaraTheme {
				MeetingRecordingComposerStrip(
					state = state,
					player = FakePlayer(),
					onPause = {},
					onResume = {},
					onFinish = {},
					onRetry = { actions += "recover" },
					onRename = { _, _ -> },
					onAdd = { _, _ -> },
					onDiscard = { actions += "discard" },
					addEnabled = true,
				)
			}
		}

		compose.onNodeWithText("Finalizing Research").assertIsDisplayed()
		compose.onNodeWithText("Saved 1:05 · joining checkpoints").assertIsDisplayed()
		compose.runOnIdle { state = MeetingRecordingState.Failed("id", "Finalization was interrupted", recoverable = true) }
		compose.onNodeWithText("Finalization was interrupted").assertIsDisplayed()
		compose.onNodeWithText("Recover").performClick()
		compose.onNodeWithContentDescription("Discard meeting recording").performClick()
		compose.runOnIdle { assertEquals(listOf("recover", "discard"), actions) }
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
