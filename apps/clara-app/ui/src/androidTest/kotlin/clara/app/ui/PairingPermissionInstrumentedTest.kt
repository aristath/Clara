package clara.app.ui

import android.content.Context
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import clara.app.system.service.DataSyncService
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class PairingPermissionInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun deniedCameraPermissionExplainsRecoveryAndOpensSettings() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		DataSyncService.unpair(context)
		var permissionRequests = 0
		var settingsOpened = false

		compose.setContent {
			ClaraTheme {
				ClaraApp(
					cameraPermissionGranted = { false },
					requestCameraPermission = { reportResult ->
						permissionRequests += 1
						reportResult(false)
					},
					openAppSettings = { settingsOpened = true },
				)
			}
		}

		compose.onNodeWithText("Scan QR code").performClick()
		compose.onNodeWithText("Camera permission is required to scan the pairing code").assertIsDisplayed()
		compose.onNodeWithText("Open camera settings").assertIsDisplayed().performClick()

		compose.runOnIdle {
			assertEquals(1, permissionRequests)
			assertTrue(settingsOpened)
		}
	}

	@Test
	fun malformedManualRecoveryExplainsTheInvalidFieldWithoutSavingPairing() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		DataSyncService.unpair(context)

		compose.setContent { ClaraTheme { ClaraApp() } }

		compose.onNodeWithText("Manual pairing (advanced)").performClick()
		compose.onNodeWithText("Box public key (base64)").performTextInput("short")
		compose.onNodeWithText("User").performTextInput("user-1")
		compose.onNodeWithText("Onion address").performTextInput("a".repeat(56) + ".onion")
		compose.onNodeWithText("4-digit PIN").performTextInput("0000")
		compose
			.onNodeWithText("4-digit PIN")
			.assert(SemanticsMatcher("is a password field") { it.config.contains(SemanticsProperties.Password) })
		compose.onNodeWithText("Connect").performScrollTo().performClick()
		compose
			.onNodeWithText("Box public key must be the 32-byte base64 key shown by Clara")
			.performScrollTo()
			.assertIsDisplayed()

		compose.runOnIdle { assertFalse(DataSyncService.hasPairing(context)) }
	}

	@Test
	fun rejectedPairingCommitRetainsTheRecoveryFormAndCanBeRetried() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		DataSyncService.unpair(context)
		var acceptPairing = false
		var attempts = 0
		compose.setContent {
			ClaraTheme {
				ClaraApp(
					savePairing = { _, _, _, _, _, _, _ ->
						attempts += 1
						acceptPairing
					},
				)
			}
		}

		compose.onNodeWithText("Manual pairing (advanced)").performClick()
		compose.onNodeWithText("Box public key (base64)").performTextInput("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
		compose.onNodeWithText("User").performTextInput("user-1")
		compose.onNodeWithText("Onion address").performTextInput("a".repeat(56) + ".onion")
		compose.onNodeWithText("4-digit PIN").performTextInput("1234")
		compose.onNodeWithText("Connect").performScrollTo().performClick()

		compose.onNodeWithText("Couldn’t save this pairing on the phone. Free storage and try again.").assertIsDisplayed()
		compose.onNodeWithText("user-1").assertIsDisplayed()
		compose.runOnIdle { acceptPairing = true }
		compose.onNodeWithText("Connect").performScrollTo().performClick()

		compose.onNodeWithText("Couldn’t save this pairing on the phone. Free storage and try again.").assertDoesNotExist()
		compose.onNodeWithText("Manual pairing (advanced)").assertDoesNotExist()
		compose.runOnIdle { assertEquals(2, attempts) }
	}
}
