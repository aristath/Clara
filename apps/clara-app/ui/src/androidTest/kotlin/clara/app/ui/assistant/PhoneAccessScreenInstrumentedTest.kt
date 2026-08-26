package clara.app.ui.assistant

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.ui.design.ClaraTheme
import clara.app.system.notifications.NotificationCapturePreferences
import clara.app.system.notifications.NotificationCaptureMode
import clara.app.system.sync.MirrorDb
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

	@Test
	fun selectedButInactiveAssistantIsNotReportedAsWorking() {
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state =
						AssistantAccessState(
							roleAvailable = true,
							roleHeld = true,
							serviceActive = false,
							microphoneGranted = true,
						),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onAddQuickSettingsTile = {},
				)
			}
		}

		compose.onNodeWithText("Selected; Android has not activated Clara").assertIsDisplayed()
	}

	@Test
	fun notificationAwarenessRequiresAndroidAccess() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state = AssistantAccessState(roleAvailable = false, roleHeld = false, microphoneGranted = true),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onOpenNotificationAccess = { actions += "grant" },
					onEnableNotificationCapture = { actions += "enable" },
					onManageNotificationCapture = { actions += "manage" },
					onAddQuickSettingsTile = {},
				)
			}
		}
		compose.onNodeWithText("Off; Android access not granted").assertIsDisplayed()
		compose.onNodeWithText("Grant access").performClick()
		compose.runOnIdle { assertEquals(listOf("grant"), actions) }
	}

	@Test
	fun notificationCaptureRequiresSeparateConsentAfterAndroidAccess() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				PhoneAccessPanel(
					state =
						AssistantAccessState(
							roleAvailable = false,
							roleHeld = false,
							microphoneGranted = true,
							notificationListenerGranted = true,
							notificationCapture = NotificationCapturePreferences(enabled = false),
						),
					onRequestAssistant = {},
					onRequestMicrophone = {},
					onOpenAssistantSettings = {},
					onEnableNotificationCapture = { actions += "enable" },
					onAddQuickSettingsTile = {},
				)
			}
		}
		compose.onNodeWithText("Access granted; capture remains off").assertIsDisplayed()
		compose.onNodeWithText("Turn on").performClick()
		compose.runOnIdle { assertEquals(listOf("enable"), actions) }
	}

	@Test
	fun notificationSourceManagerExposesIndependentAppAndChannelRules() {
		val actions = mutableListOf<String>()
		val source =
			MirrorDb.PhoneNotificationSource(
				packageName = "org.example.chat",
				channelId = "mentions",
				appName = "Example Chat",
				channelName = "Mentions",
				category = "msg",
				lastSeenAt = 100,
				observedCount = 2,
			)
		compose.setContent {
			ClaraTheme {
				NotificationAwarenessDialog(
					preferences = NotificationCapturePreferences(enabled = true),
					sources = listOf(source),
					rulesVersion = 0,
					appMode = { NotificationCaptureMode.DEFAULT },
					channelMode = { NotificationCaptureMode.EXCLUDE },
					onEnabled = {},
					onSensitive = {},
					onOngoing = {},
					onSystem = {},
					onAppMode = { _, mode -> actions += "app:$mode" },
					onChannelMode = { _, mode -> actions += "channel:$mode" },
					onDismiss = { actions += "done" },
				)
			}
		}

		compose.onNodeWithText("Example Chat").assertIsDisplayed()
		compose.onNodeWithText("Mentions").assertIsDisplayed()
		compose.onNodeWithText("Default").performClick()
		compose.onNodeWithText("Exclude").performClick()
		compose.onNodeWithText("Done").performClick()
		compose.runOnIdle {
			assertEquals(listOf("app:INCLUDE", "channel:DEFAULT", "done"), actions)
		}
	}
}
