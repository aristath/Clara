package clara.app.system.service

import clara.app.system.pipe.BoxEndpoint
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals

class ClaraBackgroundSyncTest {
	@Test
	fun `Tor is usable only after bootstrap reaches one hundred percent`() {
		assertEquals(false, ClaraBackgroundSync.isTorBootstrapComplete(null))
		assertEquals(false, ClaraBackgroundSync.isTorBootstrapComplete("NOTICE BOOTSTRAP PROGRESS=85 TAG=handshake"))
		assertEquals(true, ClaraBackgroundSync.isTorBootstrapComplete("NOTICE BOOTSTRAP PROGRESS=100 TAG=done SUMMARY=\"Done\""))
	}

	@Test
	fun `bounded catch-up always acquires Tor before dialing the onion`() =
		runTest {
			val endpoint = BoxEndpoint("a".repeat(56) + ".onion", 4100)
			var attempted: Pair<BoxEndpoint, Int>? = null
			val outcome =
				ClaraBackgroundSync.tryTorRoute(
					endpoint = endpoint,
					acquireTorSocks = { 9050 },
					attempt = { endpoint, socks ->
						attempted = endpoint to socks
					},
				)

			assertEquals(BackgroundSyncOutcome.SYNCED, outcome)
			assertEquals(endpoint to 9050, attempted)
		}

	@Test
	fun `bounded catch-up retries after the onion attempt fails`() =
		runTest {
			var attempts = 0
			val outcome =
				ClaraBackgroundSync.tryTorRoute(
					endpoint = BoxEndpoint("a".repeat(56) + ".onion", 4100),
					acquireTorSocks = { 9050 },
					attempt = { _, _ ->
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
				ClaraBackgroundSync.tryTorRoute(
					endpoint = BoxEndpoint("a".repeat(56) + ".onion", 4100),
					acquireTorSocks = { 9050 },
					attempt = { _, _ -> withTimeout(1) { awaitCancellation() } },
				)

			assertEquals(BackgroundSyncOutcome.RETRY, outcome)
		}
}
