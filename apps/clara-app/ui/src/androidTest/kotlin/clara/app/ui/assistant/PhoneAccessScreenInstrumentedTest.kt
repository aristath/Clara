package clara.app.ui.assistant

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class PhoneAccessScreenInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun roleAndMicrophoneActionsReflectEffectiveAccess() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state = AssistantAccessState(roleAvailable = true, roleHeld = false, microphoneGranted = false),
					onRequestAssistant = { actions += "assistant" },
					onRequestMicrophone = { actions += "microphone" },
					onOpenAssistantSettings = { actions += "settings" },
					onAddQuickSettingsTile = { actions += "tile" },
				)
			}
		}

		compose.onNodeWithText("Another assistant is selected").assertIsDisplayed()
		compose.onNodeWithText("Microphone off", substring = true).assertTextContains("text remains available", substring = true)
		compose.onNodeWithText("Choose Clara").performClick()
		compose.onNodeWithText("Allow microphone").performClick()
		compose.onNodeWithText("Add tile").performClick()
		compose.runOnIdle { assertEquals(listOf("assistant", "microphone", "tile"), actions) }
	}

	@Test
	fun activeAssistantOffersTheAndroidSettingsHandoff() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state = AssistantAccessState(roleAvailable = true, roleHeld = true, microphoneGranted = true),
					onRequestAssistant = { actions += "assistant" },
					onRequestMicrophone = { actions += "microphone" },
					onOpenAssistantSettings = { actions += "settings" },
					quickSettingsTileStatus = "Already in Quick Settings",
					onAddQuickSettingsTile = { actions += "tile" },
				)
			}
		}

		compose.onNodeWithText("Clara is the default").assertIsDisplayed()
		compose.onNodeWithText("Microphone allowed").assertIsDisplayed()
		compose.onNodeWithText("Already in Quick Settings").assertIsDisplayed()
		compose.onNodeWithText("Change").performClick()
		compose.runOnIdle { assertEquals(listOf("settings"), actions) }
	}
}
