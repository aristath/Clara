package clara.app.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class NotificationPermissionPrimerInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun rejectedAnswerRemainsVisibleAndRetryable() {
		var shown by mutableStateOf(true)
		var accepted = false
		var attempts = 0
		compose.setContent {
			ClaraTheme {
				if (shown) {
					NotificationPermissionPrimer(
						onAllow = {
							attempts += 1
							accepted.also { if (it) shown = false }
						},
						onNotNow = { false },
					)
				}
			}
		}

		compose.onNodeWithText("Allow notifications").performClick()
		compose.onNodeWithText("Couldn’t save this notification choice. Free storage and try again.").assertIsDisplayed()
		compose.onNodeWithText("Stay in the loop").assertIsDisplayed()

		accepted = true
		compose.onNodeWithText("Allow notifications").performClick()
		compose.onNodeWithText("Stay in the loop").assertDoesNotExist()
		compose.runOnIdle { assertEquals(2, attempts) }
	}

	@Test
	fun interruptedUnpairExplainsTheSafetyBoundaryAndOffersRetry() {
		var retried = 0
		compose.setContent {
			ClaraTheme {
				PendingUnpairRecoveryPanel(
					error = "Android couldn’t finish erasing Clara’s local data. Free storage and retry cleanup.",
					onRetry = { retried += 1 },
				)
			}
		}

		compose.onNodeWithText("Finishing secure cleanup").assertIsDisplayed()
		compose.onNodeWithText("Clara will not reconnect or accept another pairing", substring = true).assertIsDisplayed()
		compose.onNodeWithText("Retry cleanup").performClick()
		compose.runOnIdle { assertEquals(1, retried) }
	}
}
