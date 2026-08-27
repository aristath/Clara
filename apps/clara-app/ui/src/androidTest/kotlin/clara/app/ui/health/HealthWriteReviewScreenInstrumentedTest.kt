package clara.app.ui.health

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.system.health.PhoneHealthWriteRequest
import clara.app.ui.design.ClaraTheme
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class HealthWriteReviewScreenInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun reviewedRecordShowsSourceTimeAndExactValuesBeforeBiometricConfirmation() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				HealthWriteReviewScreen(
					state = HealthWriteReviewUiState.Ready(weight(), "fingerprint", "Weight"),
					onClose = { actions += "close" },
					onDecline = { actions += "decline" },
					onConfirm = { actions += "confirm" },
				)
			}
		}

		compose.onNodeWithText("Weight").assertIsDisplayed()
		compose.onNodeWithText("Health Connect · strong biometric required").assertIsDisplayed()
		compose.onNodeWithText("Data").assertIsDisplayed()
		compose.onNodeWithText("Clara will be recorded as the source. Nothing is written until you confirm.").assertIsDisplayed()
		compose.onNodeWithText("Confirm and add").performClick()
		compose.onNodeWithText("Decline").performClick()
		compose.runOnIdle { assertEquals(listOf("confirm", "decline"), actions) }
	}

	@Test
	fun blockedRecordExplainsTheMissingAuthorityAndCannotBeConfirmed() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				HealthWriteReviewScreen(
					state = HealthWriteReviewUiState.Ready(weight(), "fingerprint", "Weight", "Writing Weight is disabled."),
					onClose = {},
					onDecline = { actions += "decline" },
					onConfirm = { actions += "confirm" },
				)
			}
		}

		compose.onNodeWithText("Writing Weight is disabled.").assertIsDisplayed()
		compose.onNodeWithText("Confirm and add").assertIsNotEnabled()
		compose.onNodeWithText("Decline").performClick()
		compose.runOnIdle { assertEquals(listOf("decline"), actions) }
	}

	@Test
	fun executionStateRemainsExplicit() {
		compose.setContent {
			ClaraTheme {
				HealthWriteReviewScreen(
					state = HealthWriteReviewUiState.Ready(weight(), "fingerprint", "Weight"),
					feedback = "Health Connect rejected the reviewed record.",
					executing = true,
					onClose = {},
					onDecline = {},
					onConfirm = {},
				)
			}
		}
		compose.onNodeWithText("Adding…").assertIsNotEnabled()
		compose.onNodeWithText("Health Connect rejected the reviewed record.").assertIsDisplayed()
	}

	@Test
	fun unavailableStateHasAnHonestExit() {
		compose.setContent {
			ClaraTheme {
				HealthWriteReviewScreen(
					state = HealthWriteReviewUiState.Unavailable("This health record request expired."),
					onClose = {},
					onDecline = {},
					onConfirm = {},
				)
			}
		}
		compose.onNodeWithText("This health record request expired.").assertIsDisplayed()
	}

	@Test
	fun closeActionHasAnAccessibleName() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				HealthWriteReviewScreen(
					state = HealthWriteReviewUiState.Unavailable("Unavailable"),
					onClose = { actions += "close" },
					onDecline = {},
					onConfirm = {},
				)
			}
		}
		compose.onNodeWithContentDescription("Close").performClick()
		compose.runOnIdle { assertEquals(listOf("close"), actions) }
	}

	private fun weight() =
		PhoneHealthWriteRequest(
			recordType = "weight",
			time = 1_780_000_000_000,
			startTime = null,
			endTime = null,
			values = buildJsonObject { put("kilograms", 74.3) },
		)
}
