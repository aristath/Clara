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
}
