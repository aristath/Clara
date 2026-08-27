package clara.app.ui.accessibility

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.performClick
import clara.app.system.accessibility.AccessibilityAction
import clara.app.system.accessibility.AccessibilityRisk
import clara.app.system.accessibility.AccessibilitySelector
import clara.app.system.accessibility.AccessibilityStep
import clara.app.system.accessibility.AccessibilityWorkflow
import clara.app.system.device.PhoneDeviceCommand
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class AccessibilityReviewScreenInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun ordinaryWorkflowShowsExactAppsAndOrderedActionsBeforeRunning() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				AccessibilityReviewScreen(
					state = AccessibilityReviewUiState.Ready(command(false), mapOf(PACKAGE to "Example Editor")),
					onClose = { actions += "close" },
					onDecline = { actions += "decline" },
					onConfirm = { actions += "run" },
					onOpenClaraSettings = { actions += "clara-settings" },
					onOpenAndroidSettings = { actions += "android-settings" },
				)
			}
		}

		compose.onNodeWithText("Publish the reviewed draft").assertIsDisplayed()
		assertEquals(4, compose.onAllNodesWithText("Example Editor").fetchSemanticsNodes().size)
		compose.onNodeWithText("Open app").assertIsDisplayed()
		compose.onNodeWithText("Enter “Release notes”").assertIsDisplayed()
		compose.onNodeWithText("Tap “Publish”").assertIsDisplayed()
		compose.onNodeWithText("Run").performClick()
		compose.onNodeWithText("Decline").performClick()
		compose.runOnIdle { assertEquals(listOf("run", "decline"), actions) }
	}

	@Test
	fun sensitiveWorkflowRequiresTheDedicatedConfirmationPath() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				AccessibilityReviewScreen(
					state = AccessibilityReviewUiState.Ready(command(true), mapOf(PACKAGE to "Example Editor")),
					onClose = {},
					onDecline = {},
					onConfirm = { actions += "biometric" },
					onOpenClaraSettings = {},
					onOpenAndroidSettings = {},
				)
			}
		}

		compose.onNodeWithText("Sensitive action · biometric confirmation required").assertIsDisplayed()
		compose.onNodeWithText("Confirm and run").performClick()
		compose.runOnIdle { assertEquals(listOf("biometric"), actions) }
	}

	@Test
	fun blockedWorkflowExplainsAuthorityAndOffersBothSettingsHandoffs() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				AccessibilityReviewScreen(
					state = AccessibilityReviewUiState.Ready(command(false), mapOf(PACKAGE to "Example Editor"), "Not allowed for Example Editor."),
					onClose = {},
					onDecline = { actions += "decline" },
					onConfirm = {},
					onOpenClaraSettings = { actions += "clara" },
					onOpenAndroidSettings = { actions += "android" },
				)
			}
		}

		compose.onNodeWithText("Not allowed for Example Editor.").assertIsDisplayed()
		assertEquals(0, compose.onAllNodesWithText("Run").fetchSemanticsNodes().size)
		compose.onNodeWithText("Decline").performClick()
		compose.onNodeWithText("Phone access").performClick()
		compose.onNodeWithText("Android settings").performClick()
		compose.runOnIdle { assertEquals(listOf("decline", "clara", "android"), actions) }
	}

	@Test
	fun unavailableWorkflowHasOneHonestExit() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				AccessibilityReviewScreen(
					state = AccessibilityReviewUiState.Unavailable("This device-control request expired."),
					onClose = { actions += "close" },
					onDecline = {},
					onConfirm = {},
					onOpenClaraSettings = {},
					onOpenAndroidSettings = {},
				)
			}
		}

		compose.onNodeWithText("This device-control request expired.").assertIsDisplayed()
		compose.onNodeWithText("Close").performClick()
		compose.runOnIdle { assertEquals(listOf("close"), actions) }
	}

	@Test
	fun headerCloseIsAccessible() {
		val actions = mutableListOf<String>()
		compose.setContent {
			ClaraTheme {
				AccessibilityReviewScreen(
					state = AccessibilityReviewUiState.Unavailable("Unavailable"),
					onClose = { actions += "close" },
					onDecline = {},
					onConfirm = {},
					onOpenClaraSettings = {},
					onOpenAndroidSettings = {},
				)
			}
		}
		compose.onNodeWithContentDescription("Close").performClick()
		compose.runOnIdle { assertEquals(listOf("close"), actions) }
	}

	private fun command(sensitive: Boolean): PhoneDeviceCommand =
		PhoneDeviceCommand(
			id = "00000000-0000-4000-8000-000000000060",
			kind = "accessibility_workflow",
			recipient = null,
			body = null,
			phoneNumber = null,
			contactId = null,
			contactDraft = null,
			locationPrecision = null,
			navigationQuery = null,
			navigationLatitude = null,
			navigationLongitude = null,
			navigationLabel = null,
			navigationMode = null,
			accessibilityWorkflow =
				AccessibilityWorkflow(
					userRequest = "Publish the reviewed draft",
					allowedPackages = listOf(PACKAGE),
					steps =
						listOf(
							AccessibilityStep("open", AccessibilityAction.LAUNCH, PACKAGE),
							AccessibilityStep("title", AccessibilityAction.SET_TEXT, PACKAGE, AccessibilitySelector(viewId = "$PACKAGE:id/title"), text = "Release notes"),
							AccessibilityStep("publish", AccessibilityAction.CLICK, PACKAGE, AccessibilitySelector(text = "Publish")),
						),
					risk = if (sensitive) AccessibilityRisk.SENSITIVE else AccessibilityRisk.ORDINARY,
				),
			requestedBy = "user",
			confirmationPolicy = if (sensitive) "biometric" else "always",
			createdAt = 1,
			expiresAt = Long.MAX_VALUE,
		)

	private companion object {
		const val PACKAGE = "com.example.editor"
	}
}
