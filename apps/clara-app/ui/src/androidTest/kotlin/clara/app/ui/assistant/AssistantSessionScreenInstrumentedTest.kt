package clara.app.ui.assistant

import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import clara.app.system.chat.ChatDelivery
import clara.app.system.chat.ChatMsg
import clara.app.system.chat.ChatPart
import clara.app.system.service.ConnectionSnapshot
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class AssistantSessionScreenInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun pairedSessionShowsContextCollapsedAndProvidesTextVoiceAndContinuationActions() {
		val actions = mutableListOf<String>()
		val context = ChatPart.ExternalContext("android_assist", "Firefox", text = "Visible page", capturedAt = 1)
		compose.setContent {
			var query by remember { mutableStateOf("") }
			ClaraTheme {
				AssistantSessionScreen(
					paired = true,
					connection = ConnectionSnapshot(connected = true),
					messages =
						listOf(
							ChatMsg("pending", "user", "Summarize it", 1, delivery = ChatDelivery.SENDING),
							ChatMsg("__stream__", "assistant", "### Summary\n\nIn progress", 2, live = true),
						),
					assistContext = context,
					query = query,
					listening = false,
					error = null,
					conversationStarted = true,
					onQueryChange = { query = it; actions += "text:$it" },
					onToggleListening = { actions += "voice" },
					onSend = { actions += "send" },
					onOpenApp = { actions += "open" },
					onClose = { actions += "close" },
				)
			}
		}

		compose.onNodeWithText("Tor connected").assertIsDisplayed()
		compose.onNodeWithText("Screen context · Firefox").assertIsDisplayed()
		compose.onAllNodesWithText("Visible page").assertCountEquals(0)
		compose.onNodeWithContentDescription("Expand screen context").performClick()
		compose.onNodeWithText("Visible page").assertIsDisplayed()
		compose.onNodeWithText("Summary").assertIsDisplayed()
		compose.onNodeWithText("Sending…").assertIsDisplayed()
		compose.onNodeWithText("Ask Clara…").performTextInput("hello")
		compose.onNodeWithContentDescription("Speak to Clara").performClick()
		compose.onNodeWithContentDescription("Continue in Clara").performClick()
		compose.onNodeWithContentDescription("Close Clara").performClick()
		compose.runOnIdle {
			assertEquals(listOf("text:hello", "voice", "open", "close"), actions)
		}
	}

	@Test
	fun unpairedSessionOffersPairingWithoutAComposer() {
		compose.setContent {
			ClaraTheme {
				AssistantSessionScreen(
					paired = false,
					connection = ConnectionSnapshot(),
					messages = emptyList(),
					assistContext = null,
					query = "",
					listening = false,
					error = null,
					conversationStarted = false,
					onQueryChange = {},
					onToggleListening = {},
					onSend = {},
					onOpenApp = {},
					onClose = {},
				)
			}
		}

		compose.onNodeWithText("Pair this phone with Clara to use the assistant.").assertIsDisplayed()
		compose.onNodeWithText("Open Clara").assertIsDisplayed()
		compose.onAllNodesWithText("Ask Clara…").assertCountEquals(0)
	}

	@Test
	fun unsentPairedSessionCanContinueInTheFullAppWithoutLosingItsDraft() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				AssistantSessionScreen(
					paired = true,
					connection = ConnectionSnapshot(),
					messages = emptyList(),
					assistContext = ChatPart.ExternalContext("android_assist", "Browser", text = "Visible page", capturedAt = 1),
					query = "Summarize this",
					listening = false,
					error = null,
					conversationStarted = false,
					onQueryChange = {},
					onToggleListening = {},
					onSend = {},
					onOpenApp = { actions += "open" },
					onClose = {},
				)
			}
		}

		compose.onNodeWithContentDescription("Continue in Clara").performClick()
		compose.runOnIdle { assertEquals(listOf("open"), actions) }
	}
}
