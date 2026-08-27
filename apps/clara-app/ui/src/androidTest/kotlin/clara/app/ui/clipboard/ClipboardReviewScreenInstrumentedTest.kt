package clara.app.ui.clipboard

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.performClick
import androidx.compose.runtime.mutableStateOf
import clara.app.system.clipboard.PhoneClipboardSnapshot
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ClipboardReviewScreenInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun readReviewShowsExactTextAndRequiresExplicitShare() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				ClipboardReviewScreen(
					state = ClipboardReviewUiState.ReadReady("fingerprint", PhoneClipboardSnapshot("  exact\ntext  ", false)),
					revealed = false,
					executing = false,
					onClose = { actions += "close" },
					onDecline = { actions += "decline" },
					onConfirm = { actions += "share" },
					onRetry = { actions += "retry" },
					onToggleReveal = { actions += "reveal" },
				)
			}
		}

		compose.onNodeWithText("  exact\ntext  ").assertIsDisplayed()
		compose.onNodeWithText("Share with Clara").performClick()
		compose.onNodeWithText("Decline").performClick()
		compose.runOnIdle { assertEquals(listOf("share", "decline"), actions) }
	}

	@Test
	fun sensitiveWriteIsHiddenUntilExplicitlyRevealed() {
		val revealed = mutableStateOf(false)
		compose.setContent {
			ClaraTheme {
				ClipboardReviewScreen(
					state = ClipboardReviewUiState.WriteReady("fingerprint", "secret-token", true),
					revealed = revealed.value,
					executing = false,
					onClose = {},
					onDecline = {},
					onConfirm = {},
					onRetry = {},
					onToggleReveal = { revealed.value = !revealed.value },
				)
			}
		}

		compose.onAllNodesWithText("secret-token").assertCountEquals(0)
		compose.onNodeWithText("Sensitive text is hidden until you choose to reveal it.").assertIsDisplayed()
		compose.onNodeWithText("Show text").performClick()
		compose.onNodeWithText("secret-token").assertIsDisplayed()
		compose.onNodeWithText("Copy").assertIsDisplayed()
	}

	@Test
	fun readFailureExplainsTheBoundaryAndAllowsRetryOrDecline() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				ClipboardReviewScreen(
					state = ClipboardReviewUiState.AwaitingRead("fingerprint", "The Android clipboard is empty."),
					revealed = false,
					executing = false,
					onClose = {},
					onDecline = { actions += "decline" },
					onConfirm = {},
					onRetry = { actions += "retry" },
					onToggleReveal = {},
				)
			}
		}

		compose.onNodeWithText("Nothing is shared until you confirm.", substring = true).assertIsDisplayed()
		compose.onNodeWithText("The Android clipboard is empty.").assertIsDisplayed()
		compose.onNodeWithText("Read clipboard").performClick()
		compose.onNodeWithText("Decline").performClick()
		compose.runOnIdle { assertEquals(listOf("retry", "decline"), actions) }
	}
}
