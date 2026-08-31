package clara.app.ui

import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class MainActivityLifecycleTest {
	@Test
	fun `background stop keeps the live pipe across ordinary activity pauses`() {
		assertTrue(MainActivity.ACTIVITY_REPLACEMENT_GRACE_MS >= 60_000L)
	}

	@Test
	fun `background stop applies only to the pairing generation that scheduled it`() {
		assertTrue(shouldApplyScheduledBackgroundStop(scheduledPairingEpoch = 4, currentPairingEpoch = 4, appStillVisible = false))
		assertFalse(shouldApplyScheduledBackgroundStop(scheduledPairingEpoch = 4, currentPairingEpoch = 5, appStillVisible = false))
		assertFalse(shouldApplyScheduledBackgroundStop(scheduledPairingEpoch = 4, currentPairingEpoch = 4, appStillVisible = true))
	}
}
