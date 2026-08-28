package clara.app.ui.components

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class ChatMarkdownInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun webLinkRequiresReviewBeforeLeavingClara() {
		val handler = RecordingUriHandler()
		compose.setContent {
			CompositionLocalProvider(LocalUriHandler provides handler) {
				ClaraTheme { ChatMarkdown("[Safe link](https://example.com/private?q=1)") }
			}
		}

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Safe link").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Safe link").performClick()
		compose.onNodeWithText("Open example.com?").assertIsDisplayed()
		compose.onNodeWithText("https://example.com/private?q=1").assertIsDisplayed()
		compose.runOnIdle { assertTrue(handler.opened.isEmpty()) }

		compose.onNodeWithText("Open link").performClick()
		compose.runOnIdle { assertEquals(listOf("https://example.com/private?q=1"), handler.opened) }
		compose.onNodeWithText("Open example.com?").assertDoesNotExist()
	}

	@Test
	fun capabilityLinkIsBlockedWithoutCallingAndroid() {
		val handler = RecordingUriHandler()
		compose.setContent {
			CompositionLocalProvider(LocalUriHandler provides handler) {
				ClaraTheme { ChatMarkdown("[Do not run](intent://scan/#Intent;scheme=zxing;end)") }
			}
		}

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Do not run").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Do not run").performClick()
		compose.onNodeWithText("Link blocked").assertIsDisplayed()
		compose.onNodeWithText("Clara opens only explicit HTTP or HTTPS links", substring = true).assertIsDisplayed()
		compose.runOnIdle { assertTrue(handler.opened.isEmpty()) }
	}

	@Test
	fun cleartextLinkWarnsAndCancelKeepsTheUserInClara() {
		val handler = RecordingUriHandler()
		compose.setContent {
			CompositionLocalProvider(LocalUriHandler provides handler) {
				ClaraTheme { ChatMarkdown("[Old site](http://example.com/)") }
			}
		}

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Old site").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Old site").performClick()
		compose.onNodeWithText("This website does not use an encrypted HTTPS connection.").assertIsDisplayed()
		compose.onNodeWithText("Cancel").performClick()
		compose.onNodeWithText("Open example.com?").assertDoesNotExist()
		compose.runOnIdle { assertTrue(handler.opened.isEmpty()) }
	}

	@Test
	fun androidOpenFailureRemainsVisibleAndRecoverable() {
		val handler = RecordingUriHandler(fail = true)
		compose.setContent {
			CompositionLocalProvider(LocalUriHandler provides handler) {
				ClaraTheme { ChatMarkdown("[Unavailable site](https://example.com/)") }
			}
		}

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Unavailable site").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Unavailable site").performClick()
		compose.onNodeWithText("Open link").performClick()
		compose.onNodeWithText("Couldn’t open link").assertIsDisplayed()
		compose.onNodeWithText("Android could not find an app that can safely open this web link.").assertIsDisplayed()
		compose.onNodeWithText("OK").performClick()
		compose.onNodeWithText("Couldn’t open link").assertDoesNotExist()
	}

	private class RecordingUriHandler(
		private val fail: Boolean = false,
	) : UriHandler {
		val opened = mutableListOf<String>()

		override fun openUri(uri: String) {
			if (fail) error("No browser")
			opened += uri
		}
	}
}
