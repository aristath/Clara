package clara.app.system.service

import clara.app.system.pipe.BoxEndpoint
import kotlinx.coroutines.test.runTest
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
	fun `bounded catch-up falls through direct failure to Tor`() =
		runTest {
			val attempted = mutableListOf<Pair<BoxEndpoint.Rung, Int?>>()
			val outcome =
				ClaraBackgroundSync.tryBackgroundRoutes(
					routes =
						listOf(
							BoxEndpoint("192.168.1.2", 4100, BoxEndpoint.Rung.LAN_V4),
							BoxEndpoint("clara-test.onion", 4100, BoxEndpoint.Rung.TOR),
						),
					acquireTorSocks = { 9050 },
					attempt = { endpoint, socks ->
						attempted += endpoint.rung to socks
						if (endpoint.rung != BoxEndpoint.Rung.TOR) error("offline")
					},
				)

			assertEquals(BackgroundSyncOutcome.SYNCED, outcome)
			assertEquals(
				listOf(BoxEndpoint.Rung.LAN_V4 to null, BoxEndpoint.Rung.TOR to 9050),
				attempted,
			)
		}

	@Test
	fun `bounded catch-up retries only after every route fails`() =
		runTest {
			var attempts = 0
			val outcome =
				ClaraBackgroundSync.tryBackgroundRoutes(
					routes =
						listOf(
							BoxEndpoint("192.168.1.2", 4100, BoxEndpoint.Rung.LAN_V4),
							BoxEndpoint("clara-test.onion", 4100, BoxEndpoint.Rung.TOR),
						),
					acquireTorSocks = { 9050 },
					attempt = { _, _ ->
						attempts += 1
						error("offline")
					},
				)

			assertEquals(BackgroundSyncOutcome.RETRY, outcome)
			assertEquals(2, attempts)
		}
}
