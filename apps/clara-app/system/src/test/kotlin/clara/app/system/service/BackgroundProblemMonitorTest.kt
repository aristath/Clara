package clara.app.system.service

import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class BackgroundProblemMonitorTest {
	@Test
	fun `connection outage is reported only after four failures spanning forty five minutes`() {
		var state = BackgroundProblemState()
		val start = 1_000L
		for (offset in listOf(0L, 15 * 60_000L, 30 * 60_000L)) {
			val transition = backgroundProblemTransition(state, BackgroundSyncOutcome.RETRY, start + offset)
			assertNull(transition.alert)
			state = transition.state
		}
		val alert = backgroundProblemTransition(state, BackgroundSyncOutcome.RETRY, start + 45 * 60_000L)
		assertEquals(BackgroundProblemAlert.CLARA_UNREACHABLE, alert.alert)
		assertTrue(alert.state.outageAlerted)

		val repeated = backgroundProblemTransition(alert.state, BackgroundSyncOutcome.RETRY, start + 60 * 60_000L)
		assertNull(repeated.alert)
	}

	@Test
	fun `successful sync resets and clears connection alerts`() {
		val transition =
			backgroundProblemTransition(
				BackgroundProblemState(100, 7, outageAlerted = true, authAlerted = true),
				BackgroundSyncOutcome.SYNCED,
				200,
			)

		assertEquals(BackgroundProblemState(), transition.state)
		assertTrue(transition.clearConnectionAlerts)
	}

	@Test
	fun `authentication rejection alerts once until connectivity recovers`() {
		val first = backgroundProblemTransition(BackgroundProblemState(), BackgroundSyncOutcome.AUTH_REJECTED, 100)
		assertEquals(BackgroundProblemAlert.AUTH_REJECTED, first.alert)
		assertTrue(first.state.authAlerted)

		val repeated = backgroundProblemTransition(first.state, BackgroundSyncOutcome.AUTH_REJECTED, 200)
		assertNull(repeated.alert)
		assertFalse(repeated.clearConnectionAlerts)
	}

	@Test
	fun `permission denial does not consume a future alert`() {
		val unavailable =
			backgroundProblemTransition(
				BackgroundProblemState(firstFailureAt = 100, consecutiveFailures = 3),
				BackgroundSyncOutcome.RETRY,
				100 + 45 * 60_000L,
				notificationsAvailable = false,
			)
		assertNull(unavailable.alert)
		assertFalse(unavailable.state.outageAlerted)

		val available =
			backgroundProblemTransition(
				unavailable.state,
				BackgroundSyncOutcome.RETRY,
				100 + 60 * 60_000L,
				notificationsAvailable = true,
			)
		assertEquals(BackgroundProblemAlert.CLARA_UNREACHABLE, available.alert)
	}

	@Test
	fun `live foreground connection does not disturb background failure tracking`() {
		val state = BackgroundProblemState(100, 2)
		assertEquals(state, backgroundProblemTransition(state, BackgroundSyncOutcome.LIVE_CHANNEL_ACTIVE, 200).state)
	}
}
