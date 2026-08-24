package clara.app.ui

import android.content.Context
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import clara.app.system.service.DataSyncService
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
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
}
