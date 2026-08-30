package clara.app.system.sync

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals

@OptIn(ExperimentalCoroutinesApi::class)
class EventDrivenSyncBehaviorTest {
	@Test
	fun `an idle connected phone performs no recurring Core requests`() =
		runTest {
			var requests = 0
			val loop = EventDrivenSyncLoop(backgroundScope, synchronize = { requests += 1 })

			runCurrent()
			assertEquals(1, requests, "connecting should perform one cursor catch-up")

			advanceTimeBy(5 * 60_000L)
			runCurrent()
			assertEquals(1, requests, "an unchanged Core must not be polled while the phone is idle")

			loop.close()
		}

	@Test
	fun `a Core event becomes visible immediately without waiting for a timer`() =
		runTest {
			var requests = 0
			val loop = EventDrivenSyncLoop(backgroundScope, synchronize = { requests += 1 })
			runCurrent()

			loop.wake()
			runCurrent()

			assertEquals(2, requests, "the pushed Core event should start catch-up in the same scheduler turn")
			loop.close()
		}

	@Test
	fun `a Core event arriving during catch-up is never lost`() =
		runTest {
			var requests = 0
			val firstCatchUpCanFinish = CompletableDeferred<Unit>()
			val loop =
				EventDrivenSyncLoop(
					scope = backgroundScope,
					synchronize = {
						requests += 1
						if (requests == 1) firstCatchUpCanFinish.await()
					},
				)

			runCurrent()
			assertEquals(1, requests)
			loop.wake()
			firstCatchUpCanFinish.complete(Unit)
			runCurrent()

			assertEquals(2, requests, "the event received during the first catch-up must cause a follow-up catch-up")
			loop.close()
		}

	@Test
	fun `a temporary sync failure retries and then returns to zero idle traffic`() =
		runTest {
			var requests = 0
			val loop =
				EventDrivenSyncLoop(
					scope = backgroundScope,
					synchronize = {
						requests += 1
						if (requests == 1) error("temporary transport failure")
					},
					initialRetryDelayMs = 1_000L,
				)

			runCurrent()
			assertEquals(1, requests)
			advanceTimeBy(999L)
			runCurrent()
			assertEquals(1, requests)
			advanceTimeBy(1L)
			runCurrent()
			assertEquals(2, requests)

			advanceTimeBy(5 * 60_000L)
			runCurrent()
			assertEquals(2, requests, "successful recovery must not turn into polling")
			loop.close()
		}
}
