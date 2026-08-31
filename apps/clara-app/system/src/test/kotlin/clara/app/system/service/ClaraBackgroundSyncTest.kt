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
	fun `foreground and background Tor sessions never overlap during handoff`() =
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
	fun `Tor is usable only after bootstrap reaches one hundred percent`() {
		assertEquals(false, ClaraBackgroundSync.isTorBootstrapComplete(null))
		assertEquals(false, ClaraBackgroundSync.isTorBootstrapComplete("NOTICE BOOTSTRAP PROGRESS=85 TAG=handshake"))
		assertEquals(true, ClaraBackgroundSync.isTorBootstrapComplete("NOTICE BOOTSTRAP PROGRESS=100 TAG=done SUMMARY=\"Done\""))
	}

	@Test
	fun `Tor runtime parses every valid TCP socks listener representation`() {
		assertEquals(9050, TorRuntime.socksPortFromInfo("\"127.0.0.1:9050\""))
		assertEquals(39051, TorRuntime.socksPortFromInfo("\"[::1]:39051\""))
		assertEquals(9150, TorRuntime.socksPortFromInfo("\"unix:/data/local/tor.sock\" \"127.0.0.1:9150\""))
		assertEquals(null, TorRuntime.socksPortFromInfo(null))
		assertEquals(null, TorRuntime.socksPortFromInfo("\"unix:/data/local/tor.sock\""))
		assertEquals(null, TorRuntime.socksPortFromInfo("\"127.0.0.1:70000\""))
	}

	@Test
	fun `bounded catch-up acquires Tor before dialing an onion endpoint`() =
		runTest {
			val endpoint = BoxEndpoint("a".repeat(56) + ".onion", 4100)
			var attempted: Pair<BoxEndpoint, Int>? = null
			val outcome =
				ClaraBackgroundSync.tryRoute(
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
	fun `bounded catch-up skips Tor for a cloudflare endpoint`() =
		runTest {
			val endpoint = BoxEndpoint.cloudflare("wss://clara.example.invalid/api/pipe/ws", "user-1", "token_12345678901234567890")
			var torAcquired = false
			var attempted: Pair<BoxEndpoint, Int>? = null
			val outcome =
				ClaraBackgroundSync.tryRoute(
					endpoint = endpoint,
					acquireTorSocks = {
						torAcquired = true
						9050
					},
					attempt = { attemptedEndpoint, socks ->
						attempted = attemptedEndpoint to socks
					},
				)

			assertEquals(BackgroundSyncOutcome.SYNCED, outcome)
			assertEquals(false, torAcquired)
			assertEquals(endpoint to 0, attempted)
		}

	@Test
	fun `bounded catch-up retries after the endpoint attempt fails`() =
		runTest {
			var attempts = 0
			val outcome =
				ClaraBackgroundSync.tryRoute(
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
				ClaraBackgroundSync.tryRoute(
					endpoint = BoxEndpoint("a".repeat(56) + ".onion", 4100),
					acquireTorSocks = { 9050 },
					attempt = { _, _ -> withTimeout(1) { awaitCancellation() } },
				)

			assertEquals(BackgroundSyncOutcome.RETRY, outcome)
		}
}
