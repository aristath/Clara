package clara.app.system.service

import clara.app.system.pipe.BoxEndpoint
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ClaraBackgroundSyncTest {
	@Test
	fun `foreground and background pipe sessions never overlap during handoff`() =
		runTest {
			val foregroundEntered = CompletableDeferred<Unit>()
			val releaseForeground = CompletableDeferred<Unit>()
			var activeSessions = 0
			var maximumActiveSessions = 0

			val foreground =
				launch {
					PipeTransportCoordinator.withTransport {
						activeSessions += 1
						maximumActiveSessions = maxOf(maximumActiveSessions, activeSessions)
						foregroundEntered.complete(Unit)
						try {
							releaseForeground.await()
						} finally {
							activeSessions -= 1
						}
					}
				}
			foregroundEntered.await()

			val backgroundEntered = CompletableDeferred<Unit>()
			val background =
				async {
					PipeTransportCoordinator.withTransport {
						activeSessions += 1
						maximumActiveSessions = maxOf(maximumActiveSessions, activeSessions)
						backgroundEntered.complete(Unit)
						activeSessions -= 1
					}
				}
			testScheduler.runCurrent()
			assertFalse(backgroundEntered.isCompleted)

			releaseForeground.complete(Unit)
			foreground.join()
			background.await()

			assertTrue(backgroundEntered.isCompleted)
			assertEquals(1, maximumActiveSessions)
		}

	@Test
	fun `bounded catch-up dials the configured cloudflare endpoint`() =
		runTest {
			val endpoint = testEndpoint()
			var attempted: BoxEndpoint? = null
			val outcome =
				ClaraBackgroundSync.tryRoute(
					endpoint = endpoint,
					attempt = { attemptedEndpoint ->
						attempted = attemptedEndpoint
					},
				)

			assertEquals(BackgroundSyncOutcome.SYNCED, outcome)
			assertEquals(endpoint, attempted)
		}

	@Test
	fun `bounded catch-up retries after the endpoint attempt fails`() =
		runTest {
			var attempts = 0
			val outcome =
				ClaraBackgroundSync.tryRoute(
					endpoint = testEndpoint(),
					attempt = {
						attempts += 1
						error("offline")
					},
				)

			assertEquals(BackgroundSyncOutcome.RETRY, outcome)
			assertEquals(1, attempts)
		}

	@Test
	fun `bounded catch-up converts an individual Pipe timeout into a retry`() =
		runTest {
			val outcome =
				ClaraBackgroundSync.tryRoute(
					endpoint = testEndpoint(),
					attempt = { withTimeout(1) { awaitCancellation() } },
				)

			assertEquals(BackgroundSyncOutcome.RETRY, outcome)
		}

	private fun testEndpoint(): BoxEndpoint =
		BoxEndpoint("wss://clara.example.invalid/api/pipe/ws", "user-1", "token_12345678901234567890")
}
