package clara.app.ui.calling

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class CallReviewScreenInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun exactNumberAndImmediateEffectAreVisibleBeforeConfirmation() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				CallReviewScreen(
					state = CallReviewUiState.Ready("+30 690 000 0000", "fingerprint"),
					onClose = { actions += "close" },
					onDecline = { actions += "decline" },
					onConfirm = { actions += "confirm" },
				)
			}
		}

		compose.onNodeWithText("+30 690 000 0000").assertIsDisplayed()
		compose.onNodeWithText(
			"Android will start this call immediately after strong biometric confirmation. Clara does not become your dialer or read your call history.",
		).assertIsDisplayed()
		compose.onNodeWithText("Authenticate and call").performClick()
		compose.onNodeWithText("Decline").performClick()
		compose.runOnIdle { assertEquals(listOf("confirm", "decline"), actions) }
	}

	@Test
	fun executionStateAndFailuresRemainExplicit() {
		compose.setContent {
			ClaraTheme {
				CallReviewScreen(
					state = CallReviewUiState.Ready("+306900000000", "fingerprint"),
					feedback = "Call permission was not granted. Nothing was called.",
					executing = true,
					onClose = {},
					onDecline = {},
					onConfirm = {},
				)
			}
		}

		compose.onNodeWithText("Calling…").assertIsNotEnabled()
		compose.onNodeWithText("Call permission was not granted. Nothing was called.").assertIsDisplayed()
	}

	@Test
	fun permanentlyDeniedPermissionOffersAndroidSettingsInsteadOfADeadRetry() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				CallReviewScreen(
					state = CallReviewUiState.Ready("+306900000000", "fingerprint"),
					feedback = "Call permission is blocked in Android settings. Nothing was called.",
					permissionSettingsRequired = true,
					onClose = {},
					onDecline = {},
					onConfirm = { actions += "confirm" },
					onOpenPermissionSettings = { actions += "settings" },
				)
			}
		}

		compose.onAllNodesWithText("Authenticate and call").assertCountEquals(0)
		compose.onNodeWithText("Open permission settings").performClick()
		compose.runOnIdle { assertEquals(listOf("settings"), actions) }
	}

	@Test
	fun unavailableRequestHasAnAccessibleExit() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				CallReviewScreen(
					state = CallReviewUiState.Unavailable("This call request expired."),
					onClose = { actions += "close" },
					onDecline = {},
					onConfirm = {},
				)
			}
		}

		compose.onNodeWithText("This call request expired.").assertIsDisplayed()
		compose.onNodeWithContentDescription("Close").performClick()
		compose.runOnIdle { assertEquals(listOf("close"), actions) }
	}
}
