package clara.app.ui.screen

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import java.io.File

class ScreenRecordingUiInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun recordingAndReviewStatesExposeOnlyTheRelevantControls() {
		var state by mutableStateOf<ScreenRecordingState>(ScreenRecordingState.Recording("id", 1_250, paused = false))
		val actions = mutableListOf<String>()
		val recording = ScreenRecording("id", File("recording.mp4"), "Screen recording.mp4", 1, 2_000, 4_096, 720, 1_280)
		compose.setContent {
			ClaraTheme {
				ScreenRecordingComposerStrip(
					state = state,
					onPause = { actions += "pause" },
					onResume = { actions += "resume" },
					onFinish = { actions += "finish" },
					onPreview = { actions += "preview" },
					onAdd = { actions += "add" },
					onDiscard = { actions += "discard" },
					addEnabled = true,
				)
			}
		}

		compose.onNodeWithText("Screen recording").assertIsDisplayed()
		compose.onNodeWithText("0:01 · video only").assertIsDisplayed()
		compose.onNodeWithContentDescription("Pause screen recording").performClick()
		compose.onNodeWithContentDescription("Finish screen recording").performClick()
		compose.runOnIdle { state = ScreenRecordingState.Ready(recording, "Screen sharing ended from Android.") }
		compose.onNodeWithText("0:02 · 4.0 KB · 720×1280").assertIsDisplayed()
		compose.onNodeWithText("Screen sharing ended from Android.").assertIsDisplayed()
		compose.onNodeWithText("Preview").performClick()
		compose.onNodeWithText("Add").performClick()
		compose.runOnIdle { assertEquals(listOf("pause", "finish", "preview", "add"), actions) }
	}
}
