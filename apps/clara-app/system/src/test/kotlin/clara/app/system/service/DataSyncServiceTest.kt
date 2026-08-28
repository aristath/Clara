package clara.app.system.service

import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import org.junit.jupiter.api.Test
import java.util.concurrent.Executors
import java.util.concurrent.CancellationException
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DataSyncServiceTest {
	@Test
	fun `pairing secrets and reconnect are staged only after durable identity commit`() {
		var staged = 0
		assertFalse(commitPairingState(commit = { false }) { staged += 1 })
		assertEquals(0, staged)
		assertFalse(commitPairingState(commit = { error("storage unavailable") }) { staged += 1 })
		assertEquals(0, staged)
		assertTrue(commitPairingState(commit = { true }) { staged += 1 })
		assertEquals(1, staged)
	}

	@Test
	fun `unpair cleanup runs every idempotent step and finalizes only after all succeed`() {
		val order = mutableListOf<String>()
		assertFalse(
			completeUnpairCleanup(
				steps =
					listOf(
						{ order += "first"; true },
						{ order += "failed"; false },
						{ order += "last"; true },
					),
				finalize = { order += "finalize"; true },
			),
		)
		assertEquals(listOf("first", "failed", "last"), order)

		order.clear()
		assertTrue(
			completeUnpairCleanup(
				steps = listOf({ order += "first"; true }, { order += "last"; true }),
				finalize = { order += "finalize"; true },
			),
		)
		assertEquals(listOf("first", "last", "finalize"), order)
	}

	@Test
	fun `superseded dial cannot close its replacement`() {
		val oldAttempt = Any()
		val replacement = Any()
		val closed = mutableListOf<Any>()

		val remaining = releaseOwnedConnection(oldAttempt, replacement, closed::add)

		assertTrue(remaining === replacement)
		assertTrue(closed.single() === oldAttempt)
		assertTrue(releaseOwnedConnection(replacement, replacement, closed::add) == null)
	}

	@Test
	fun `pipe operations leave the caller thread`() {
		val caller = Executors.newSingleThreadExecutor { task -> Thread(task, "android-main-test") }.asCoroutineDispatcher()
		val pipe = Executors.newSingleThreadExecutor { task -> Thread(task, "clara-pipe-io-test") }.asCoroutineDispatcher()
		try {
			runBlocking(caller) {
				assertTrue(Thread.currentThread().name.startsWith("android-main-test"))
				val result = performPipeIo(pipe) { Thread.currentThread().name }
				assertTrue(result.startsWith("clara-pipe-io-test"))
				assertTrue(Thread.currentThread().name.startsWith("android-main-test"))
			}
		} finally {
			caller.close()
			pipe.close()
		}
	}

	@Test
	fun `side effect free Pipe reads retry one lost response deadline`() =
		runBlocking {
			var attempts = 0
			val result =
				retryTimedOutPipeRead {
					attempts += 1
					if (attempts == 1) withTimeout(1) { awaitCancellation() }
					"recovered"
				}

			assertEquals("recovered", result)
			assertEquals(2, attempts)
		}

	@Test
	fun `Pipe read retry never repeats semantic failures or caller cancellation`() =
		runBlocking {
			var semanticAttempts = 0
			assertFailsWith<IllegalStateException> {
				retryTimedOutPipeRead<String> {
					semanticAttempts += 1
					error("Core rejected the request")
				}
			}
			assertEquals(1, semanticAttempts)

			var cancellationAttempts = 0
			assertFailsWith<CancellationException> {
				retryTimedOutPipeRead<String> {
					cancellationAttempts += 1
					throw CancellationException("caller stopped")
				}
			}
			assertEquals(1, cancellationAttempts)
		}

	@Test
	fun `heartbeat waits for application traffic instead of closing a busy pipe`() {
		val heartbeat = PipeHeartbeatPolicy(intervalTicks = 3)

		assertFalse(heartbeat.onTick(inFlightRequests = 0))
		assertFalse(heartbeat.onTick(inFlightRequests = 0))
		assertFalse(heartbeat.onTick(inFlightRequests = 1))
		assertFalse(heartbeat.onTick(inFlightRequests = 2))
		assertTrue(heartbeat.onTick(inFlightRequests = 0))
		assertFalse(heartbeat.onTick(inFlightRequests = 0))
	}

	@Test
	fun `auth rejections are actionable and never echo protocol input`() {
		assertEquals(
			"Pairing code expired or already used — scan a fresh one",
			authRejectionMessage("invalid_pairing_token", usedPairingToken = true, usedManualPin = false),
		)
		assertEquals(
			"User or PIN was not accepted — check both before trying again",
			authRejectionMessage("invalid_credentials", usedPairingToken = false, usedManualPin = true),
		)
		val unknown = authRejectionMessage("private-protocol-detail", usedPairingToken = false, usedManualPin = false)
		assertFalse(unknown.contains("private-protocol-detail"))
	}

	@Test
	fun `persistent notification never echoes private dial details`() {
		assertEquals("Private connection active", liveNotificationText(connected = true, error = "ignored"))
		assertEquals("Connecting privately", liveNotificationText(connected = false, error = null))
		val text = liveNotificationText(connected = false, error = "secret-box.onion:4100 refused")
		assertEquals("Private connection unavailable — retrying", text)
		assertFalse(text.contains("secret-box.onion"))
	}

	@Test
	fun `selected session history accepts only ordered rows for the exact session`() {
		val page =
			parseSessionMessagePage(
				Json.parseToJsonElement(
					"""{"sessionId":"selected","messages":[{"id":7,"session_id":"selected","role":"user","content":"one","created_at":10},{"id":9,"session_id":"selected","role":"assistant","content":"two","created_at":11}],"nextBeforeId":7}""",
				),
				"selected",
			)
		assertEquals(setOf("messages:7", "messages:9"), page?.rows?.keys)
		assertEquals(7L, page?.nextBeforeId)

		assertEquals(
			null,
			parseSessionMessagePage(
				Json.parseToJsonElement(
					"""{"sessionId":"selected","messages":[{"id":9,"session_id":"other","role":"user","content":"private","created_at":11}],"nextBeforeId":null}""",
				),
				"selected",
			),
		)
		assertEquals(
			null,
			parseSessionMessagePage(
				Json.parseToJsonElement(
					"""{"sessionId":"selected","messages":[{"id":9,"session_id":"selected","role":"user","content":"newer","created_at":11},{"id":7,"session_id":"selected","role":"assistant","content":"older","created_at":10}],"nextBeforeId":null}""",
				),
				"selected",
			),
		)
		assertEquals(
			null,
			parseSessionMessagePage(
				Json.parseToJsonElement(
					"""{"sessionId":"selected","messages":[{"id":7,"session_id":"selected","role":"user","content":"one","created_at":10},{"id":9,"session_id":"selected","role":"assistant","content":"two","created_at":11}],"nextBeforeId":6}""",
				),
				"selected",
			),
		)
	}
}
