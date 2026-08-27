package clara.app.ui.files

import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadPurpose
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import java.io.File

class UploadQueueCardInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun completedVoiceTransferShowsBoxTranscriptionAndRemainsCancellable() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				UploadQueueCard(
					pending = voiceNote(),
					active = true,
					sent = 4_096,
					total = 4_096,
					onRetry = { actions += "retry" },
					onDiscard = { actions += "cancel" },
				)
			}
		}

		compose.onNodeWithText("Transcribing on Clara…").assertIsDisplayed()
		compose.onAllNodesWithText("4 KB of 4 KB").assertCountEquals(0)
		compose.onNodeWithText("Cancel").performClick()
		compose.runOnIdle { assertEquals(listOf("cancel"), actions) }
	}

	@Test
	fun ordinaryTransferNeverClaimsToBeTranscribing() {
		compose.setContent {
			ClaraTheme {
				UploadQueueCard(
					pending = voiceNote().copy(transcribeAudio = false),
					active = true,
					sent = 4_096,
					total = 4_096,
					onRetry = {},
					onDiscard = {},
				)
			}
		}

		compose.onAllNodesWithText("Transcribing on Clara…").assertCountEquals(0)
		compose.onNodeWithText("4 KB of 4 KB").assertIsDisplayed()
	}

	private fun voiceNote() =
		PendingUpload(
			file = File("voice.m4a"),
			source = RemoteFileSource.WORKSPACE,
			purpose = UploadPurpose.CHAT,
			path = "Incoming/Android/voice.m4a",
			filename = "Voice note.m4a",
			mimeType = "audio/mp4",
			transcribeAudio = true,
		)
}
